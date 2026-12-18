#!/usr/bin/env python3
"""AimTracker Sync — interfaz gráfica Windows para jugadoras.

Experiencia objetivo: doble clic, aceptar consentimiento, pegar código de
vinculación (y dirección del receptor si el coach la comparte), y dejar que la
aplicación sincronice automáticamente los archivos oficiales de KovaaK's.
Todo el procesamiento de red y archivos ocurre en un hilo de trabajo; la
interfaz Tk permanece receptiva. En Windows el token se guarda cifrado con
DPAPI del usuario (nunca en texto plano si DPAPI está disponible).
"""

from __future__ import annotations

import argparse
import contextlib
import ctypes
import io
import json
import os
import queue
import sys
import tempfile
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

TOOLS_DIR = Path(__file__).resolve().parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))
try:
    import kovaaks_sync_client as core
except Exception as exc:  # pragma: no cover
    print(f"No se pudo cargar el núcleo de sincronización: {exc}", file=sys.stderr)
    raise SystemExit(2) from exc

GUI_VERSION = "2.0.0"
APP_TITLE = "AimTracker Sync"
MUTEX_NAME = "Local\\AimTrackerSyncSingleInstance"
WELCOME_VERSION = 1
AUTOSTART_REG_VALUE = "AimTrackerSync"

try:
    import tkinter as tk
    from tkinter import filedialog, messagebox, ttk
except Exception as exc:  # pragma: no cover
    tk = None  # type: ignore[assignment]
    _TK_IMPORT_ERROR = str(exc)
else:
    _TK_IMPORT_ERROR = ""

try:
    import pystray  # type: ignore[import-not-found]
    from PIL import Image, ImageDraw  # type: ignore[import-not-found]
except Exception:  # pragma: no cover - optional in source runs
    pystray = None  # type: ignore[assignment]
    Image = None  # type: ignore[assignment]
    ImageDraw = None  # type: ignore[assignment]

WELCOME_TEXT_ES = (
    "AimTracker Sync registra automáticamente tus resultados de KovaaK's para tu coach.\n\n"
    "Qué hace:\n"
    "• Lee únicamente los archivos oficiales de resultados de KovaaK's:\n"
    "  stats\\*.csv y performances\\*.perf dentro de la carpeta del juego.\n"
    "• Envía al receptor de tu coach: nombre del escenario, hash, fecha de inicio,\n"
    "  puntuación, precisión, bajas, disparos, daño, TTK y pausas del intento.\n"
    "• Comparte el alias del equipo, versión, hash de instalación y número de perfiles.\n"
    "• Sincroniza en segundo plano, incluso si no tienes AimTracker abierto;\n"
    "  si no hay internet guarda los resultados pendientes y los reenvía después.\n\n"
    "Qué NO hace:\n"
    "• No modifica KovaaK's ni lee memoria de procesos.\n"
    "• No pide contraseñas de Steam ni de KovaaK's.\n"
    "• No accede a archivos personales ajenos al entrenamiento.\n"
    "• No requiere permisos de administrador.\n\n"
    "Puedes pausar la sincronización, cerrar la aplicación o revocar este dispositivo\n"
    "desde la propia aplicación o desde AimTracker en la computadora de tu coach."
)


WELCOME_TEXT_EN = (
    "AimTracker Sync automatically shares KovaaK's results with your coach.\n\n"
    "It reads the CSV and PERF results in the game's stats and performances folders. "
    "It sends scenario names, hashes, start times, scores, accuracy, kills, shots, damage, "
    "TTK and pauses to the selected receiver. Your device alias, game and client versions, "
    "installation hash and number of Steam profiles are also shared.\n\n"
    "Sync runs in the background. While offline, results are queued locally for retry.\n\n"
    "The client does not change the game, inspect its memory, request Steam or game "
    "passwords, or require administrator rights.\n\n"
    "You can pause, exit or unpair at any time. Your coach can also revoke this device."
)


def _now_ms() -> int:
    return int(time.time() * 1000)


def _fmt_time(ms: int | None) -> str:
    if not ms:
        return "—"
    try:
        return (
            datetime.fromtimestamp(ms / 1000, tz=UTC)
            .astimezone()
            .strftime(core.tr("%d/%m/%Y %H:%M:%S", "%Y-%m-%d %H:%M:%S"))
        )
    except Exception:
        return "—"


def acquire_single_instance():
    if os.name != "nt":
        return True, None
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.CreateMutexW(None, False, MUTEX_NAME)
        if not handle:
            return True, None
        if kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
            return False, handle
        return True, handle
    except Exception:
        return True, None


def autostart_command() -> str:
    if getattr(sys, "frozen", False):
        return f'"{Path(sys.executable).resolve()}" --background'
    return f'"{Path(sys.executable).resolve()}" "{Path(__file__).resolve()}" --background'


def is_autostart_enabled() -> bool:
    if os.name != "nt":
        return False
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run") as key:
            value, _kind = winreg.QueryValueEx(key, AUTOSTART_REG_VALUE)
            return bool(value)
    except OSError:
        return False


def set_autostart(enabled: bool) -> tuple[bool, str]:
    if os.name != "nt":
        return False, core.tr(
            "El inicio automático solo está disponible en Windows.", "Automatic startup is available only on Windows."
        )
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Run",
            0,
            winreg.KEY_SET_VALUE,
        ) as key:
            if enabled:
                winreg.SetValueEx(key, AUTOSTART_REG_VALUE, 0, winreg.REG_SZ, autostart_command())
            else:
                try:
                    winreg.DeleteValue(key, AUTOSTART_REG_VALUE)
                except FileNotFoundError:
                    pass
        return True, ""
    except Exception as exc:
        return False, core.tr(
            f"No se pudo cambiar el inicio automático: {exc}", f"Could not change startup settings: {exc}"
        )


def parse_invite(value: str) -> tuple[str | None, str | None]:
    """Accept a raw code or an ATSYNC1.<base64-url-server>.<CODE> invitation."""
    text = value.strip()
    if text.startswith("ATSYNC1."):
        parts = text.split(".")
        if len(parts) == 3:
            encoded = parts[1]
            encoded += "=" * (-len(encoded) % 4)
            try:
                import base64

                server = base64.urlsafe_b64decode(encoded.encode("ascii")).decode("utf-8")
                return server.strip().rstrip("/"), parts[2].strip()
            except Exception:
                return None, None
    return None, text or None


def local_date_for_ms(start_utc_ms: int, timezone_name: str) -> str | None:
    try:
        from zoneinfo import ZoneInfo

        return (
            datetime.fromtimestamp(start_utc_ms / 1000, tz=UTC).astimezone(ZoneInfo(timezone_name)).strftime("%Y-%m-%d")
        )
    except Exception:
        return None


def todays_attempts_from_scan(scan: dict[str, Any], plan: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not plan:
        return []
    date = str(plan.get("date") or "")
    tz = str(plan.get("timezone") or core.DEFAULT_TIMEZONE)
    if not date:
        return []
    result = []
    for attempt in scan.get("attempts", []):
        started = attempt.get("challengeStartUtcMs", attempt.get("challenge_start_utc_ms"))
        if not isinstance(started, int):
            continue
        day = local_date_for_ms(started, tz)
        if day != date:
            continue
        result.append(
            {
                "scenarioName": attempt.get("scenarioName", attempt.get("scenario_name", "")),
                "challengeStartUtcMs": started,
                "score": attempt.get("score"),
                "accuracy": attempt.get("accuracy"),
                "confidence": attempt.get("confidence", ""),
                "source": attempt.get("source", ""),
                "eligible": bool(attempt.get("eligible")),
            }
        )
    return result


class SyncApp:
    def __init__(self, root: tk.Tk, *, hidden: bool = False, smoke: bool = False) -> None:
        self.root = root
        self.smoke = smoke
        self.hidden = hidden
        self.explicit_exit = False
        self.paused = False
        self.state_lock = threading.RLock()
        self.state: dict[str, Any] = core.load_state()
        self.ui_queue: queue.Queue[dict[str, Any]] = queue.Queue()
        self.stop_event = threading.Event()
        self.wake_event = threading.Event()
        self.force_scan_requested = False
        self.last_remote_status: dict[str, Any] | None = None
        self.last_plan: dict[str, Any] | None = None
        self.last_progress: list[dict[str, Any]] = []
        self.last_scan_attempts: list[dict[str, Any]] = []
        self.last_network_ok: bool | None = None
        self.last_error: str | None = None
        self.revoked = False
        self.tray_icon = None
        self.tray_thread: threading.Thread | None = None
        self.current_screen = ""
        self.settings_window: tk.Toplevel | None = None

        root.title(APP_TITLE)
        root.geometry("900x680")
        root.minsize(820, 600)
        try:
            root.configure(bg="#0d1017")
            style = ttk.Style(root)
            try:
                style.theme_use("clam")
            except Exception:
                pass
            style.configure("TFrame", background="#0d1017")
            style.configure("Card.TFrame", background="#151a24")
            style.configure("TLabel", background="#0d1017", foreground="#eef0f4", font=("Segoe UI", 10))
            style.configure("Muted.TLabel", background="#0d1017", foreground="#9aa3b2", font=("Segoe UI", 9))
            style.configure("Card.TLabel", background="#151a24", foreground="#eef0f4", font=("Segoe UI", 10))
            style.configure(
                "CardTitle.TLabel", background="#151a24", foreground="#9aa3b2", font=("Segoe UI", 8, "bold")
            )
            style.configure("Title.TLabel", background="#0d1017", foreground="#ffffff", font=("Segoe UI", 18, "bold"))
            style.configure("Sub.TLabel", background="#0d1017", foreground="#9aa3b2", font=("Segoe UI", 10))
            style.configure("Accent.TButton", font=("Segoe UI", 10, "bold"), padding=(12, 7))
            style.configure("TButton", font=("Segoe UI", 10), padding=(10, 6))
            style.configure("TCheckbutton", background="#0d1017", foreground="#eef0f4", font=("Segoe UI", 10))
            style.configure(
                "Treeview",
                background="#151a24",
                fieldbackground="#151a24",
                foreground="#eef0f4",
                rowheight=26,
                font=("Segoe UI", 9),
            )
            style.configure(
                "Treeview.Heading", background="#1d2432", foreground="#cfd5df", font=("Segoe UI", 9, "bold")
            )
            root.option_add("*TCombobox*Listbox.background", "#151a24")
            root.option_add("*TCombobox*Listbox.foreground", "#eef0f4")
        except Exception:
            pass
        self.container = ttk.Frame(root, padding=18)
        self.container.pack(fill="both", expand=True)
        self.root.protocol("WM_DELETE_WINDOW", self.on_close_window)
        self.root.bind("<Unmap>", self._on_unmap)

        if smoke:
            self.show_welcome()
            self.root.after(900, lambda: self._finish_smoke())
            return
        self.build_tray()
        self.start_worker()
        self.root.after(150, self.process_queue)
        if self.state.get("token") and self.state.get("consentAcceptedAtMs"):
            self.show_main()
            if self.hidden:
                self.hide_window()
        else:
            self.show_welcome()

    # ---- lifecycle / tray ------------------------------------------------

    def build_tray(self) -> None:
        if pystray is None or Image is None or ImageDraw is None or self.smoke:
            return
        try:
            image = Image.new("RGBA", (64, 64), (13, 16, 23, 255))
            draw = ImageDraw.Draw(image)
            draw.ellipse((8, 8, 56, 56), outline=(99, 102, 241, 255), width=5)
            draw.ellipse((25, 25, 39, 39), fill=(16, 185, 129, 255))
            draw.line((32, 4, 32, 16), fill=(238, 240, 244, 255), width=3)
            draw.line((32, 48, 32, 60), fill=(238, 240, 244, 255), width=3)
            draw.line((4, 32, 16, 32), fill=(238, 240, 244, 255), width=3)
            draw.line((48, 32, 60, 32), fill=(238, 240, 244, 255), width=3)

            def item_show(icon=None, item=None):
                self.root.after(0, self.show_window)

            def item_sync(icon=None, item=None):
                self.root.after(0, self.manual_sync)

            def item_pause(icon=None, item=None):
                self.root.after(0, self.toggle_pause)

            def item_exit(icon=None, item=None):
                self.root.after(0, self.exit_app)

            menu = pystray.Menu(
                pystray.MenuItem(core.tr("Mostrar AimTracker Sync", "Show AimTracker Sync"), item_show, default=True),
                pystray.MenuItem(core.tr("Sincronizar ahora", "Sync now"), item_sync),
                pystray.MenuItem(
                    lambda text: (
                        core.tr("Reanudar sincronización", "Resume sync")
                        if self.paused
                        else core.tr("Pausar sincronización", "Pause sync")
                    ),
                    item_pause,
                ),
                pystray.Menu.SEPARATOR,
                pystray.MenuItem(core.tr("Salir", "Exit"), item_exit),
            )
            self.tray_icon = pystray.Icon("aimtracker_sync", image, APP_TITLE, menu)
            self.tray_thread = threading.Thread(target=self.tray_icon.run, daemon=True)
            self.tray_thread.start()
        except Exception:
            self.tray_icon = None

    def _on_unmap(self, event) -> None:
        if event.widget is self.root and self.tray_icon is not None and not self.explicit_exit:
            if self.root.state() == "iconic":
                self.root.after(50, self.hide_window)

    def hide_window(self) -> None:
        if self.tray_icon is not None:
            try:
                self.root.withdraw()
            except Exception:
                pass
        else:
            try:
                self.root.iconify()
            except Exception:
                pass

    def show_window(self) -> None:
        try:
            self.root.deiconify()
            self.root.lift()
            self.root.focus_force()
        except Exception:
            pass

    def on_close_window(self) -> None:
        if self.tray_icon is not None and self.state.get("token") and not self.explicit_exit:
            self.hide_window()
            if self.state.get("hideHintShown") is not True:
                state = core.load_state()
                state["hideHintShown"] = True
                self._save_state(state)
        else:
            self.exit_app()

    def exit_app(self) -> None:
        self.explicit_exit = True
        self.stop_event.set()
        self.wake_event.set()
        try:
            self.root.after(0, self.root.quit)
        except Exception:
            pass

    def _finish_smoke(self) -> None:
        # Exercise every screen construction briefly without user interaction.
        try:
            for builder in (self.show_welcome, self.show_pairing, self.show_main):
                builder()
                self.root.update_idletasks()
            print("GUI_SMOKE_OK")
        finally:
            self.explicit_exit = True
            self.stop_event.set()
            self.wake_event.set()
            self.root.quit()

    def run(self) -> None:
        try:
            self.root.mainloop()
        finally:
            self.stop_event.set()
            self.wake_event.set()
            if self.tray_icon is not None:
                try:
                    self.tray_icon.stop()
                except Exception:
                    pass

    # ---- state helpers ---------------------------------------------------

    def _save_state(self, state: dict[str, Any]) -> None:
        with self.state_lock:
            core.save_state(state)
            self.state = state

    def _toast(self, text: str) -> None:
        try:
            self.toast_var.set(text)
        except Exception:
            pass

    # ---- screens ---------------------------------------------------------

    def clear_container(self) -> None:
        for child in self.container.winfo_children():
            child.destroy()

    def add_language_button(self, parent: Any) -> None:
        if os.getenv("AIMTRACKER_SYNC_LANGUAGE", "").lower() in {"es", "en"}:
            return

        def toggle() -> None:
            directory = core.state_dir()
            directory.mkdir(parents=True, exist_ok=True)
            (directory / "language.txt").write_text(core.tr("en", "es"), encoding="utf-8")
            if self.current_screen == "main":
                self.show_main()
            elif self.current_screen == "welcome":
                self.show_welcome()
            else:
                self.show_pairing()

        ttk.Button(parent, text=core.tr("English", "Español"), command=toggle).pack(side="left", padx=4)

    def show_welcome(self) -> None:
        self.current_screen = "welcome"
        self.clear_container()
        frame = ttk.Frame(self.container)
        frame.pack(fill="both", expand=True)
        ttk.Label(
            frame, text=core.tr("Bienvenida a AimTracker Sync", "Welcome to AimTracker Sync"), style="Title.TLabel"
        ).pack(anchor="w")
        ttk.Label(
            frame,
            text=core.tr(
                "Sincronización automática de tus resultados de KovaaK's", "Automatically sync your KovaaK's results"
            ),
            style="Sub.TLabel",
        ).pack(anchor="w", pady=(2, 12))
        box = ttk.Frame(frame, style="Card.TFrame", padding=14)
        box.pack(fill="both", expand=True)
        text = tk.Text(
            box, wrap="word", bg="#151a24", fg="#eef0f4", relief="flat", font=("Segoe UI", 10), height=18, bd=0
        )
        text.insert("1.0", core.tr(WELCOME_TEXT_ES, WELCOME_TEXT_EN))
        text.configure(state="disabled")
        text.pack(fill="both", expand=True)
        self.consent_var = tk.BooleanVar(value=bool(self.state.get("consentAcceptedAtMs")))
        check = ttk.Checkbutton(
            frame,
            text=core.tr(
                "Acepto voluntariamente que AimTracker Sync lea mis archivos oficiales de KovaaK's y envíe mis resultados al coach.",
                "I agree to let AimTracker Sync read my KovaaK's results and share them with my coach.",
            ),
            variable=self.consent_var,
        )
        check.pack(anchor="w", pady=(12, 8))
        actions = ttk.Frame(frame)
        actions.pack(fill="x")
        self.add_language_button(actions)
        ttk.Button(
            actions, text=core.tr("Continuar", "Continue"), style="Accent.TButton", command=self.accept_consent
        ).pack(side="right")
        ttk.Button(actions, text=core.tr("Salir", "Exit"), command=self.exit_app).pack(side="right", padx=(0, 8))
        if self.state.get("token") and not self.hidden:
            ttk.Label(
                frame,
                text=core.tr(
                    "Este equipo ya estaba vinculado. Acepta el consentimiento para continuar.",
                    "This PC was paired before. Give consent to continue.",
                ),
                style="Muted.TLabel",
            ).pack(anchor="w", pady=(6, 0))

    def accept_consent(self) -> None:
        if not self.consent_var.get():
            messagebox.showwarning(
                APP_TITLE,
                core.tr(
                    "Debes marcar la casilla de consentimiento para continuar.",
                    "Select the consent checkbox to continue.",
                ),
            )
            return
        state = core.load_state()
        state["consentAcceptedAtMs"] = state.get("consentAcceptedAtMs") or _now_ms()
        state["consentVersion"] = WELCOME_VERSION
        self._save_state(state)
        if state.get("token"):
            self.show_main()
            self.wake_event.set()
        else:
            self.show_pairing()

    def show_pairing(self, message: str = "") -> None:
        self.current_screen = "pairing"
        self.clear_container()
        frame = ttk.Frame(self.container)
        frame.pack(fill="both", expand=True)
        ttk.Label(frame, text=core.tr("Vincular este equipo", "Pair this PC"), style="Title.TLabel").pack(anchor="w")
        ttk.Label(
            frame,
            text=core.tr(
                "Pide a tu coach el código de vinculación y la dirección del receptor.",
                "Ask your coach for a pairing code and receiver address.",
            ),
            style="Sub.TLabel",
        ).pack(anchor="w", pady=(2, 12))
        card = ttk.Frame(frame, style="Card.TFrame", padding=16)
        card.pack(fill="x")
        ttk.Label(
            card,
            text=core.tr("Dirección del receptor (la indica tu coach)", "Receiver address from your coach"),
            style="CardTitle.TLabel",
        ).grid(row=0, column=0, sticky="w", pady=(0, 4))
        self.pair_server_var = tk.StringVar(value=str(self.state.get("serverUrl") or ""))
        ttk.Entry(card, textvariable=self.pair_server_var, width=60).grid(row=1, column=0, sticky="ew", pady=(0, 10))
        ttk.Label(
            card,
            text=core.tr("Código de vinculación (o código de invitación completo)", "Pairing code or full invitation"),
            style="CardTitle.TLabel",
        ).grid(row=2, column=0, sticky="w", pady=(0, 4))
        self.pair_code_var = tk.StringVar(value="")
        code_entry = ttk.Entry(card, textvariable=self.pair_code_var, width=36)
        code_entry.grid(row=3, column=0, sticky="w", pady=(0, 10))
        ttk.Label(
            card, text=core.tr("Nombre de este equipo (opcional)", "Device alias (optional)"), style="CardTitle.TLabel"
        ).grid(row=4, column=0, sticky="w", pady=(0, 4))
        self.pair_name_var = tk.StringVar(value=str(self.state.get("deviceName") or "Sync PC"))
        ttk.Entry(card, textvariable=self.pair_name_var, width=40).grid(row=5, column=0, sticky="w", pady=(0, 12))
        self.timezone_var = tk.StringVar(value=str(self.state.get("timezone") or core.DEFAULT_TIMEZONE))
        ttk.Label(
            card,
            text=core.tr(
                "Zona horaria del juego (IANA, p. ej. Europe/Madrid)", "Game time zone (IANA, e.g. Europe/Madrid)"
            ),
        ).grid(row=6, column=0, sticky="w")
        ttk.Entry(card, textvariable=self.timezone_var, width=40).grid(row=7, column=0, sticky="w")
        card.columnconfigure(0, weight=1)
        self.pair_status_var = tk.StringVar(value=message)
        ttk.Label(frame, textvariable=self.pair_status_var, style="Muted.TLabel", wraplength=780).pack(
            anchor="w", pady=(10, 8)
        )
        actions = ttk.Frame(frame)
        actions.pack(fill="x")
        self.add_language_button(actions)
        self.pair_button = ttk.Button(
            actions, text=core.tr("Vincular equipo", "Pair PC"), style="Accent.TButton", command=self.do_pair
        )
        self.pair_button.pack(side="right")
        if self.state.get("token"):
            ttk.Button(actions, text=core.tr("Cancelar", "Cancel"), command=self.show_main).pack(
                side="right", padx=(0, 8)
            )
        code_entry.bind("<Return>", lambda _e: self.do_pair())

    def do_pair(self) -> None:
        if self.pair_button.instate(["disabled"]):
            return
        raw_code = self.pair_code_var.get().strip()
        raw_server = self.pair_server_var.get().strip()
        invite_server, code = parse_invite(raw_code)
        if invite_server:
            raw_server = invite_server
        server = raw_server
        if not server:
            self.pair_status_var.set(
                core.tr(
                    "Indica la dirección del receptor, por ejemplo http://127.0.0.1:18972",
                    "Enter the receiver address, for example http://127.0.0.1:18972",
                )
            )
            return
        if not code:
            self.pair_status_var.set(
                core.tr(
                    "Escribe el código de vinculación que te dio tu coach.", "Enter the pairing code from your coach."
                )
            )
            return
        try:
            server = core.normalize_server(server)
            core.validate_timezone(self.timezone_var.get().strip())
        except core.ClientError as exc:
            self.pair_status_var.set(exc.message)
            return
        if not messagebox.askyesno(
            APP_TITLE, core.tr(f"¿Compartir tus resultados con {server}?", f"Share your results with {server}?")
        ):
            return
        self.pair_button.configure(state="disabled")
        self.pair_status_var.set(core.tr("Conectando con el receptor…", "Connecting to receiver…"))
        alias = self.pair_name_var.get().strip() or "Sync PC"
        timezone = self.timezone_var.get().strip()
        threading.Thread(target=self._pair_worker, args=(server, code, alias, timezone), daemon=True).start()

    def _pair_worker(self, server: str, code: str, alias: str, timezone: str) -> None:
        try:
            try:
                roots = core.discover_roots_or_raise(None)
            except core.ClientError as exc:
                if exc.code != "kovaaks_not_found":
                    raise
                roots = []
            steam_profiles = core.require_private_installation()
            response = core.http_json(
                "POST",
                f"{server}/api/device/pair",
                body={
                    "code": code,
                    "deviceName": alias,
                    "platform": "windows",
                    "installId": core.install_id_for(roots),
                    "sharedSteamProfiles": steam_profiles,
                    "appVersion": GUI_VERSION,
                },
            )
            # Never carry over a previous player’s queue, uploaded ledger or plan.
            state = {"consentVersion": WELCOME_VERSION}
            state.update(
                {
                    "serverUrl": server,
                    "token": response["token"],
                    "deviceId": response["deviceId"],
                    "playerId": response["playerId"],
                    "playerName": response.get("playerName", ""),
                    "pairedAtMs": response.get("pairedAtMs", _now_ms()),
                    "deviceName": alias,
                    "sharedSteamProfiles": steam_profiles,
                    "roots": [str(root.game_dir) for root in roots],
                    "timezone": timezone,
                    "revoked": False,
                    "lastError": None,
                }
            )
            state.setdefault("consentAcceptedAtMs", _now_ms())
            with self.state_lock:
                core.save_state(state)
                self.state = state
            self.ui_queue.put({"type": "paired", "ok": True, "playerName": state.get("playerName", "")})
        except core.ClientError as exc:
            messages = {
                "pairing_code_invalid": core.tr(
                    "El código no existe o fue reemplazado. Pide uno nuevo a tu coach.",
                    "Invalid or replaced code. Ask your coach for a new code.",
                ),
                "pairing_code_used": core.tr(
                    "Ese código ya fue utilizado. Pide uno nuevo a tu coach.",
                    "This code was already used. Ask your coach for a new code.",
                ),
                "pairing_code_expired": core.tr(
                    "El código venció. Pide uno nuevo a tu coach.", "This code expired. Ask your coach for a new code."
                ),
                "shared_install_conflict": core.tr(
                    "Esta instalación de KovaaK's ya está vinculada a otra jugadora. Habla con tu coach.",
                    "This installation is linked to another player. Contact your coach.",
                ),
                "network_unreachable": core.tr(
                    "No se pudo conectar con el receptor. Comprueba la dirección y tu red.",
                    "Cannot connect to the receiver. Check the address and network.",
                ),
                "network_timeout": core.tr(
                    "El receptor tardó demasiado en responder. Reintenta.", "Receiver timed out. Try again."
                ),
            }
            self.ui_queue.put({"type": "paired", "ok": False, "message": messages.get(exc.code, exc.message)})
        except Exception as exc:
            self.ui_queue.put(
                {
                    "type": "paired",
                    "ok": False,
                    "message": core.tr(f"Error inesperado: {exc}", f"Unexpected error: {exc}"),
                }
            )

    def show_main(self) -> None:
        self.current_screen = "main"
        self.clear_container()
        header = ttk.Frame(self.container)
        header.pack(fill="x")
        ttk.Label(header, text=APP_TITLE, style="Title.TLabel").pack(side="left")
        self.player_var = tk.StringVar(value="")
        self.team_var = tk.StringVar(value="")
        ttk.Label(header, textvariable=self.player_var, style="Sub.TLabel").pack(side="right")
        ttk.Label(self.container, textvariable=self.team_var, style="Sub.TLabel").pack(anchor="e", pady=(0, 10))

        cards = ttk.Frame(self.container)
        cards.pack(fill="x")
        self.status_vars: dict[str, tk.StringVar] = {}
        card_defs = [
            ("client", core.tr("Estado del cliente", "Client status")),
            ("connection", core.tr("Conexión", "Connection")),
            ("kovaaks", "KovaaK's"),
            ("last", core.tr("Última sincronización", "Last sync")),
            ("today", core.tr("Ejercicios registrados hoy", "Exercises logged today")),
            ("pending", core.tr("Resultados pendientes", "Pending results")),
        ]
        for index, (key, title) in enumerate(card_defs):
            card = ttk.Frame(cards, style="Card.TFrame", padding=10)
            card.grid(row=index // 3, column=index % 3, sticky="nsew", padx=4, pady=4)
            ttk.Label(card, text=title.upper(), style="CardTitle.TLabel").pack(anchor="w")
            var = tk.StringVar(value="—")
            self.status_vars[key] = var
            ttk.Label(card, textvariable=var, style="Card.TLabel", wraplength=240).pack(anchor="w", pady=(4, 0))
        for column in range(3):
            cards.columnconfigure(column, weight=1)
        self.error_var = tk.StringVar(value="")
        self.error_label = ttk.Label(
            self.container, textvariable=self.error_var, foreground="#f59e0b", background="#0d1017", wraplength=820
        )
        self.error_label.pack(anchor="w", pady=(6, 2))

        mid = ttk.Frame(self.container)
        mid.pack(fill="both", expand=True, pady=(6, 6))
        left = ttk.Frame(mid, style="Card.TFrame", padding=10)
        left.pack(side="left", fill="both", expand=True, padx=(0, 5))
        ttk.Label(left, text=core.tr("RUTINA DE HOY", "TODAY'S ROUTINE"), style="CardTitle.TLabel").pack(anchor="w")
        self.plan_title_var = tk.StringVar(value=core.tr("Sin rutina publicada todavía", "No published routine yet"))
        ttk.Label(left, textvariable=self.plan_title_var, style="Card.TLabel").pack(anchor="w", pady=(4, 6))
        columns = ("order", "scenario", "category", "state")
        self.plan_tree = ttk.Treeview(left, columns=columns, show="headings", height=9)
        for col, label, width in (
            ("order", "#", 34),
            ("scenario", core.tr("Escenario", "Scenario"), 250),
            ("category", core.tr("Categoría", "Category"), 120),
            ("state", core.tr("Progreso", "Progress"), 110),
        ):
            self.plan_tree.heading(col, text=label)
            self.plan_tree.column(col, width=width, anchor="w", stretch=(col == "scenario"))
        self.plan_tree.pack(fill="both", expand=True)

        right = ttk.Frame(mid, style="Card.TFrame", padding=10)
        right.pack(side="left", fill="both", expand=True, padx=(5, 0))
        ttk.Label(right, text=core.tr("ÚLTIMOS EJERCICIOS ENVIADOS", "RECENT UPLOADS"), style="CardTitle.TLabel").pack(
            anchor="w"
        )
        self.sent_list = tk.Listbox(
            right, bg="#151a24", fg="#eef0f4", relief="flat", highlightthickness=0, font=("Segoe UI", 9), height=10
        )
        self.sent_list.pack(fill="both", expand=True, pady=(4, 0))

        self.toast_var = tk.StringVar(value="")
        ttk.Label(self.container, textvariable=self.toast_var, style="Muted.TLabel").pack(anchor="w", pady=(0, 4))

        actions = ttk.Frame(self.container)
        actions.pack(fill="x")
        self.add_language_button(actions)
        self.sync_button = ttk.Button(
            actions, text=core.tr("Sincronizar ahora", "Sync now"), style="Accent.TButton", command=self.manual_sync
        )
        self.sync_button.pack(side="left")
        self.pause_button = ttk.Button(
            actions,
            text=core.tr("Reanudar", "Resume") if self.paused else core.tr("Pausar", "Pause"),
            command=self.toggle_pause,
        )
        self.pause_button.pack(side="left", padx=8)
        ttk.Button(actions, text=core.tr("Configuración", "Settings"), command=self.open_settings).pack(side="left")
        ttk.Button(actions, text=core.tr("Desvincular", "Unpair"), command=self.unlink_device).pack(side="right")
        ttk.Button(actions, text=core.tr("Salir", "Exit"), command=self.exit_app).pack(side="right", padx=(0, 8))
        self.refresh_main_from_state(core.load_state())

    def refresh_main_from_state(self, state: dict[str, Any]) -> None:
        if self.current_screen != "main":
            return
        self.player_var.set(
            core.tr(f"Jugadora: {state.get('playerName') or '—'}", f"Player: {state.get('playerName') or '—'}")
        )
        plan = self.last_plan
        team_name = str(plan.get("teamName") if isinstance(plan, dict) else "") or core.tr(
            "Equipo del coach", "Coach's team"
        )
        self.team_var.set(
            core.tr(
                f"Equipo: {team_name} · Dispositivo: {state.get('deviceName') or 'Sync PC'}",
                f"Team: {team_name} · Device: {state.get('deviceName') or 'Sync PC'}",
            )
        )
        if self.revoked:
            client_state = core.tr("Revocado — vuelve a vincular", "Revoked — pair again")
        elif self.paused:
            client_state = core.tr("Pausado", "Paused")
        elif state.get("token"):
            client_state = core.tr("Activo", "Active")
        else:
            client_state = core.tr("Sin vincular", "Not paired")
        self.status_vars["client"].set(client_state)
        if self.last_network_ok is True:
            self.status_vars["connection"].set(core.tr("Conectado al receptor", "Connected to receiver"))
        elif self.last_network_ok is False:
            self.status_vars["connection"].set(core.tr("Sin conexión (reintentando)", "Offline (retrying)"))
        else:
            self.status_vars["connection"].set(core.tr("Comprobando…", "Checking…"))
        roots = state.get("roots") or []
        self.status_vars["kovaaks"].set(
            core.tr(f"Detectado ({len(roots)} carpeta)", f"Found {len(roots)} folder(s)")
            if roots
            else core.tr("No detectado — elige la carpeta en Configuración", "Not found — choose a folder in Settings")
        )
        self.status_vars["last"].set(
            _fmt_time(state.get("lastSyncAtMs"))
            if state.get("lastSyncAtMs")
            else core.tr("Aún no sincronizado", "Never synced")
        )
        plan_exercises = plan.get("exercises") if isinstance(plan, dict) else []
        plan_exercises = plan_exercises if isinstance(plan_exercises, list) else []
        progress_map: dict[str, dict[str, Any]] = {}
        try:
            for item in self.last_progress:
                name = str(item.get("scenarioName", "")).strip().casefold()
                if name and name not in progress_map:
                    progress_map[name] = item
        except Exception:
            progress_map = {}
        done = sum(1 for ex in plan_exercises if str(ex.get("scenarioName", "")).strip().casefold() in progress_map)
        if plan_exercises:
            self.status_vars["today"].set(
                core.tr(f"{done} / {len(plan_exercises)} ejercicios", f"{done} / {len(plan_exercises)} exercises")
            )
        else:
            self.status_vars["today"].set(
                core.tr(
                    f"{len(self.last_progress)} intentos registrados", f"Attempts logged: {len(self.last_progress)}"
                )
            )
        pending = state.get("pendingBatches") if isinstance(state.get("pendingBatches"), list) else []
        pending_count = sum(len(batch.get("attempts", [])) for batch in pending if isinstance(batch, dict))
        self.status_vars["pending"].set(
            core.tr(f"{pending_count} intento(s) esperando envío", f"Attempts queued: {pending_count}")
        )
        if isinstance(plan, dict) and plan:
            mode = plan.get("mode")
            routine = plan.get("routineName") or "—"
            self.plan_title_var.set(
                core.tr(
                    f"{plan.get('date', '')} · {routine} · versión {plan.get('routineVersionNumber') or '—'} "
                    f"({'descanso' if mode == 'rest' else 'sin rutina' if mode == 'no_routine' else 'entrenamiento'})",
                    f"{plan.get('date', '')} · {routine} · version {plan.get('routineVersionNumber') or '—'} ({'rest' if mode == 'rest' else 'no routine' if mode == 'no_routine' else 'training'})",
                )
            )
        else:
            self.plan_title_var.set(core.tr("Sin rutina publicada todavía", "No published routine yet"))
        for row in self.plan_tree.get_children():
            self.plan_tree.delete(row)
        for index, exercise in enumerate(plan_exercises, start=1):
            name = str(exercise.get("scenarioName", ""))
            matched = progress_map.get(name.strip().casefold())
            state_text = core.tr("Completado", "Completed") if matched else core.tr("Pendiente", "Pending")
            if matched and matched.get("score") is not None:
                state_text = core.tr(
                    f"Completado · {float(matched['score']):g}", f"Completed · {float(matched['score']):g}"
                )
            self.plan_tree.insert(
                "", "end", values=(exercise.get("order", index), name, exercise.get("category", ""), state_text)
            )
        self.sent_list.delete(0, "end")
        recent = state.get("recentUploaded") if isinstance(state.get("recentUploaded"), list) else []
        for attempt in recent[:15]:
            if not isinstance(attempt, dict):
                continue
            self.sent_list.insert(
                "end",
                f"{_fmt_time(attempt.get('uploadedAtMs'))} · {str(attempt.get('scenarioName', ''))[:42]} · {attempt.get('score', '—')}",
            )
        if not recent:
            self.sent_list.insert("end", core.tr("Aún no se han enviado ejercicios.", "No exercises sent yet."))
        if self.last_error:
            self.error_var.set(self.last_error)
        elif self.revoked:
            self.error_var.set(
                core.tr(
                    "El coach revocó este dispositivo. Pide un código nuevo y vuelve a vincularlo.",
                    "Your coach revoked this device. Ask for a new code and pair again.",
                )
            )
        else:
            self.error_var.set("")

    def manual_sync(self) -> None:
        if self.revoked:
            self.show_pairing(
                core.tr(
                    "Este dispositivo fue revocado. Introduce un código nuevo.", "Device revoked. Enter a new code."
                )
            )
            return
        if self.paused:
            self._toast(
                core.tr(
                    "La sincronización está pausada. Pulsa Reanudar para sincronizar.",
                    "Sync is paused. Select Resume to continue.",
                )
            )
            return
        with self.state_lock:
            self.force_scan_requested = True
        self.wake_event.set()
        self._toast(core.tr("Solicitando sincronización…", "Requesting sync…"))

    def toggle_pause(self) -> None:
        self.paused = not self.paused
        if hasattr(self, "pause_button"):
            self.pause_button.configure(
                text=core.tr("Reanudar", "Resume") if self.paused else core.tr("Pausar", "Pause")
            )
        self._toast(
            core.tr(
                "Sincronización pausada. Los archivos nuevos se procesarán al reanudar.",
                "Sync paused. New files will be processed when you resume.",
            )
            if self.paused
            else core.tr("Sincronización reanudada.", "Sync resumed.")
        )
        self.refresh_main_from_state(core.load_state())
        if not self.paused:
            self.force_scan_requested = True
            self.wake_event.set()

    def open_settings(self) -> None:
        if self.settings_window is not None and self.settings_window.winfo_exists():
            self.settings_window.lift()
            return
        state = core.load_state()
        win = tk.Toplevel(self.root)
        self.settings_window = win
        win.title(core.tr("Configuración · AimTracker Sync", "Settings · AimTracker Sync"))
        win.geometry("680x480")
        win.configure(bg="#0d1017")
        frame = ttk.Frame(win, padding=16)
        frame.pack(fill="both", expand=True)
        ttk.Label(frame, text=core.tr("Configuración", "Settings"), style="Title.TLabel").pack(anchor="w", pady=(0, 12))
        ttk.Label(frame, text=core.tr("Dirección del receptor", "Receiver address"), style="TLabel").pack(anchor="w")
        server_var = tk.StringVar(value=str(state.get("serverUrl") or ""))
        ttk.Entry(frame, textvariable=server_var, width=60, state="readonly").pack(anchor="w", pady=(2, 10))
        ttk.Label(
            frame,
            text=core.tr(
                "Carpeta de KovaaK's (la que contiene stats y performances)",
                "KovaaK's folder containing stats and performances",
            ),
            style="TLabel",
        ).pack(anchor="w")
        root_var = tk.StringVar(value=os.pathsep.join(state.get("roots") or []))
        root_row = ttk.Frame(frame)
        root_row.pack(fill="x", pady=(2, 10))
        ttk.Entry(root_row, textvariable=root_var, width=60).pack(side="left", fill="x", expand=True)

        def browse() -> None:
            selected = filedialog.askdirectory(
                title=core.tr("Selecciona la carpeta FPSAimTrainer", "Select the FPSAimTrainer folder")
            )
            if not selected:
                return
            try:
                detected = core.discover_kovaaks_roots([selected])
            except Exception:
                detected = []
            if not detected:
                messagebox.showerror(
                    APP_TITLE,
                    core.tr(
                        "La carpeta elegida no contiene stats y performances válidos.",
                        "This folder must contain valid stats and performances directories.",
                    ),
                )
                return
            root_var.set(str(detected[0].game_dir))

        def autodetect() -> None:
            try:
                detected = core.discover_kovaaks_roots(None)
            except Exception:
                detected = []
            if not detected:
                messagebox.showwarning(
                    APP_TITLE,
                    core.tr(
                        "No se detectó KovaaK's automáticamente. Elige la carpeta manualmente.",
                        "KovaaK's was not detected. Choose the folder manually.",
                    ),
                )
                return
            root_var.set(str(detected[0].game_dir))

        ttk.Button(root_row, text=core.tr("Examinar…", "Browse…"), command=browse).pack(side="left", padx=(6, 0))
        ttk.Button(frame, text=core.tr("Detectar automáticamente", "Detect automatically"), command=autodetect).pack(
            anchor="w", pady=(0, 10)
        )
        timezone_var = tk.StringVar(value=str(state.get("timezone") or core.DEFAULT_TIMEZONE))
        ttk.Label(frame, text=core.tr("Zona horaria del juego (IANA)", "Game time zone (IANA)")).pack(anchor="w")
        ttk.Entry(frame, textvariable=timezone_var, width=40).pack(anchor="w", pady=(2, 10))
        autostart_var = tk.BooleanVar(value=is_autostart_enabled())
        ttk.Checkbutton(
            frame,
            text=core.tr(
                "Iniciar AimTracker Sync automáticamente al iniciar sesión Windows (opcional)",
                "Launch AimTracker Sync at Windows sign-in (optional)",
            ),
            variable=autostart_var,
        ).pack(anchor="w", pady=(0, 12))
        status_var = tk.StringVar(value="")
        ttk.Label(frame, textvariable=status_var, style="Muted.TLabel").pack(anchor="w", pady=(0, 8))

        def save() -> None:
            roots_input = [part.strip() for part in root_var.get().split(os.pathsep) if part.strip()]
            detected = []
            for candidate in roots_input:
                detected.extend(core.discover_kovaaks_roots([candidate]))
            if not detected:
                status_var.set(
                    core.tr(
                        "La carpeta de KovaaK's no es válida (debe contener stats y performances).",
                        "Invalid folder. Choose the folder containing stats and performances.",
                    )
                )
                return
            try:
                core.validate_timezone(timezone_var.get().strip())
            except core.ClientError as exc:
                status_var.set(exc.message)
                return
            latest = core.load_state()
            latest["timezone"] = timezone_var.get().strip()
            latest["roots"] = [str(root.game_dir) for root in detected]
            with self.state_lock:
                core.save_state(latest)
                self.state = latest
            ok, message = set_autostart(bool(autostart_var.get()))
            if not ok:
                status_var.set(message)
                return
            self.last_error = None
            self.force_scan_requested = True
            self.wake_event.set()
            self.refresh_main_from_state(latest)
            win.destroy()

        row = ttk.Frame(frame)
        row.pack(fill="x", pady=(6, 0))
        ttk.Button(
            row, text=core.tr("Guardar configuración", "Save settings"), style="Accent.TButton", command=save
        ).pack(side="right")
        ttk.Button(row, text=core.tr("Cancelar", "Cancel"), command=win.destroy).pack(side="right", padx=(0, 8))

    def unlink_device(self) -> None:
        if not messagebox.askyesno(
            APP_TITLE,
            core.tr(
                "¿Desvincular este equipo? Dejarás de sincronizar resultados hasta recibir un código nuevo.",
                "Unpair this PC? Sync will stop until you enter a new code.",
            ),
        ):
            return
        state = core.load_state()
        server = str(state.get("serverUrl") or "").rstrip("/")
        token = state.get("token")
        if server and token:
            try:
                core.http_json(
                    "POST",
                    f"{server}/api/device/revoke",
                    body={"reason": "desvinculado desde la aplicación"},
                    token=token,
                )
            except Exception:
                pass
        state.pop("token", None)
        state.pop("tokenProtected", None)
        state["revoked"] = True
        state["pendingBatches"] = []
        with self.state_lock:
            core.save_state(state)
            self.state = state
        self.revoked = False
        self.last_plan = None
        self.last_progress = []
        self.last_remote_status = None
        self.show_pairing(
            core.tr(
                "Equipo desvinculado. Introduce un nuevo código de vinculación cuando tu coach te lo dé.",
                "Device unpaired. Enter a new pairing code from your coach.",
            )
        )

    # ---- background worker / queue --------------------------------------

    def start_worker(self) -> None:
        self.worker = threading.Thread(target=self.worker_loop, name="aimtracker-sync-worker", daemon=True)
        self.worker.start()

    def worker_loop(self) -> None:
        last_remote_at = 0.0
        last_dir_sig: tuple[Any, ...] | None = None
        retry_scan_at = 0.0
        while not self.stop_event.is_set():
            self.wake_event.wait(timeout=5.0)
            self.wake_event.clear()
            if self.stop_event.is_set():
                break
            try:
                with self.state_lock:
                    state = core.load_state()
                    force = self.force_scan_requested
                    self.force_scan_requested = False
                    paused = self.paused
                token = state.get("token")
                if not token or not state.get("consentAcceptedAtMs") or state.get("revoked"):
                    continue
                server = str(state.get("serverUrl") or "").rstrip("/")
                now = time.time()
                if paused:
                    self.ui_queue.put({"type": "status", "paused": True, "state": state})
                    continue
                try:
                    core.require_private_installation(state)
                except core.ClientError as exc:
                    self.ui_queue.put({"type": "scan_error", "message": exc.message, "state": state})
                    continue
                # Remote status/plan every 15 s or when a scan/sync is forced.
                if force or now - last_remote_at >= 15.0:
                    try:
                        remote = core.http_json("GET", f"{server}/api/device/status", token=token)
                        plan_response = core.http_json("GET", f"{server}/api/device/plan", token=token)
                        last_remote_at = now
                        self.last_network_ok = True
                        self.last_remote_status = remote
                        self.last_plan = (
                            plan_response.get("plan") if isinstance(plan_response.get("plan"), dict) else None
                        )
                        self.last_error = None
                        self.ui_queue.put({"type": "remote", "ok": True, "state": state, "plan": self.last_plan})
                    except core.ClientError as exc:
                        self.last_network_ok = False
                        if exc.code in {"device_revoked", "invalid_token"}:
                            self.revoked = True
                            self.last_error = core.tr(
                                "El coach revocó este dispositivo o el token ya no es válido.",
                                "Your coach revoked this device or the token is no longer valid.",
                            )
                            state["revoked"] = True
                            with self.state_lock:
                                core.save_state(state)
                            self.ui_queue.put({"type": "revoked", "message": self.last_error})
                            continue
                        self.last_error = exc.message
                        self.ui_queue.put({"type": "remote", "ok": False, "message": exc.message, "state": state})
                # Detect KovaaK's roots and directory changes cheaply.
                roots = []
                try:
                    raw_roots = state.get("roots") or []
                    if raw_roots:
                        roots = core.discover_roots_or_raise(raw_roots)
                    else:
                        roots = core.discover_roots_or_raise(None)
                        if roots:
                            state["roots"] = [str(root.game_dir) for root in roots]
                            with self.state_lock:
                                core.save_state(state)
                except Exception:
                    self.last_error = core.tr(
                        "No se encontró la carpeta de KovaaK's. Elige la carpeta en Configuración.",
                        "KovaaK's folder missing. Choose a folder in Settings.",
                    )
                    self.ui_queue.put({"type": "kovaaks_missing", "state": state})
                    roots = []
                dir_sig = None
                if roots:
                    try:
                        dir_sig = tuple(
                            (str(root.stats_dir), root.stats_dir.stat().st_mtime_ns) for root in roots
                        ) + tuple((str(root.perf_dir), root.perf_dir.stat().st_mtime_ns) for root in roots)
                    except OSError:
                        dir_sig = None
                should_scan = bool(roots) and (
                    force or dir_sig != last_dir_sig or (retry_scan_at and now >= retry_scan_at)
                )
                if not should_scan:
                    self.ui_queue.put({"type": "status", "paused": False, "state": state})
                    continue
                scan = None
                try:
                    scan = core.scan_for_sync(
                        roots,
                        timezone_name=state.get("timezone") or core.DEFAULT_TIMEZONE,
                        guard_ms=1500,
                    )
                except Exception as exc:
                    self.last_error = core.tr(
                        f"No se pudieron leer los archivos de KovaaK's: {exc}",
                        f"Could not read KovaaK's results: {exc}",
                    )
                    self.ui_queue.put({"type": "scan_error", "message": self.last_error, "state": state})
                    continue
                last_dir_sig = dir_sig
                retry_scan_at = 0.0
                rejected_summary = scan.get("rejectedSummary") or {}
                if rejected_summary.get("still_writing"):
                    retry_scan_at = time.time() + 3.0
                self.last_scan_attempts = list(scan.get("attempts") or [])
                self.last_progress = todays_attempts_from_scan(scan, self.last_plan)
                uploaded_before = set((state.get("uploaded") if isinstance(state.get("uploaded"), dict) else {}).keys())
                args = argparse.Namespace(
                    server=server,
                    root=None,
                    timezone=state.get("timezone") or core.DEFAULT_TIMEZONE,
                    guard_ms=1500,
                    pre_scanned=scan,
                    once=True,
                )
                output = io.StringIO()
                try:
                    with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                        code = core.sync(args, state_override=state)
                except core.ClientError as exc:
                    code = 2
                    self.last_error = exc.message
                    if exc.code in {"device_revoked", "invalid_token"}:
                        self.revoked = True
                        state["revoked"] = True
                else:
                    if code == 0:
                        self.last_error = None
                with self.state_lock:
                    core.save_state(state)
                if code and state.get("pendingBatches") and not state.get("revoked"):
                    retry_scan_at = time.time() + 30.0
                uploaded_after = state.get("uploaded") if isinstance(state.get("uploaded"), dict) else {}
                new_fingerprints = [fp for fp in uploaded_after.keys() if fp not in uploaded_before]
                if new_fingerprints:
                    new_set = set(new_fingerprints)
                    newly_sent = []
                    for attempt in scan.get("attempts", []):
                        if core.attempt_fingerprint(attempt) in new_set:
                            newly_sent.append(
                                {
                                    "scenarioName": attempt.get("scenarioName", attempt.get("scenario_name")),
                                    "score": attempt.get("score"),
                                    "startedAtMs": attempt.get(
                                        "challengeStartUtcMs", attempt.get("challenge_start_utc_ms")
                                    ),
                                    "uploadedAtMs": _now_ms(),
                                }
                            )
                    recent = list(state.get("recentUploaded") if isinstance(state.get("recentUploaded"), list) else [])
                    state["recentUploaded"] = (newly_sent + recent)[:20]
                    with self.state_lock:
                        core.save_state(state)
                self.ui_queue.put(
                    {
                        "type": "synced",
                        "state": state,
                        "scan": scan,
                        "syncCode": code,
                        "message": (state.get("lastSyncMessage") or output.getvalue().strip()),
                        "rejected": rejected_summary,
                    }
                )
            except Exception as exc:  # pragma: no cover - defensive worker guard
                self.last_error = core.tr(f"Error interno de sincronización: {exc}", f"Internal sync error: {exc}")
                core.write_log(f"worker_error {type(exc).__name__}")
                self.ui_queue.put({"type": "error", "message": self.last_error})

    def process_queue(self) -> None:
        try:
            while True:
                event = self.ui_queue.get_nowait()
                self.handle_event(event)
        except queue.Empty:
            pass
        if not self.stop_event.is_set():
            try:
                self.root.after(180, self.process_queue)
            except Exception:
                pass

    def handle_event(self, event: dict[str, Any]) -> None:
        kind = event.get("type")
        if kind == "paired":
            if event.get("ok"):
                self.revoked = False
                self.last_remote_status = self.last_plan = self.last_error = None
                self.last_progress = []
                self.show_main()
                self.force_scan_requested = True
                self.wake_event.set()
            else:
                if self.current_screen == "pairing":
                    self.pair_button.configure(state="normal")
                    self.pair_status_var.set(
                        str(event.get("message") or core.tr("No se pudo vincular.", "Pairing failed."))
                    )
            return
        if kind == "revoked":
            self.revoked = True
            self.last_error = str(event.get("message") or self.last_error or "")
            if self.current_screen == "main":
                self.refresh_main_from_state(core.load_state())
            return
        if kind == "remote":
            state = event.get("state") or core.load_state()
            if event.get("ok"):
                self.last_plan = event.get("plan")
                if self.current_screen == "main":
                    self.refresh_main_from_state(state)
            else:
                self.last_error = str(event.get("message") or self.last_error or "")
                if self.current_screen == "main":
                    self.refresh_main_from_state(state)
            return
        if kind in {"synced", "scan_error", "status", "kovaaks_missing", "error"}:
            state = event.get("state") or core.load_state()
            if kind == "scan_error" or kind == "error" or kind == "kovaaks_missing":
                self.last_error = str(event.get("message") or self.last_error or "")
            if kind == "synced":
                self.last_progress = todays_attempts_from_scan(event.get("scan") or {}, self.last_plan)
                if event.get("syncCode") == 0:
                    self._toast(str(event.get("message") or core.tr("Sincronización completada.", "Sync complete.")))
                else:
                    err = (
                        (state.get("lastError") or {}).get("message")
                        if isinstance(state.get("lastError"), dict)
                        else None
                    )
                    self.last_error = err or self.last_error
                    self._toast(
                        self.last_error
                        or core.tr("No se pudo sincronizar; se reintentará.", "Sync failed. Retrying automatically.")
                    )
            if self.current_screen == "main":
                self.refresh_main_from_state(state)
            return


def run_self_test() -> int:
    """Keep the self-test away from an existing player's state and game files."""
    previous = os.environ.get("AIMTRACKER_SYNC_STATE_DIR")
    try:
        with tempfile.TemporaryDirectory(prefix="aimtracker-sync-test-") as directory:
            os.environ["AIMTRACKER_SYNC_STATE_DIR"] = directory
            return _test_isolated_state()
    finally:
        if previous is None:
            os.environ.pop("AIMTRACKER_SYNC_STATE_DIR", None)
        else:
            os.environ["AIMTRACKER_SYNC_STATE_DIR"] = previous


def _test_isolated_state() -> int:
    checks: dict[str, Any] = {"version": GUI_VERSION, "os": os.name}
    checks["tkinter"] = _TK_IMPORT_ERROR or "ok"
    try:
        protected = core.protect_token("selftest-token-value")
        checks["token_scheme"] = protected.get("scheme")
        checks["token_roundtrip"] = core.unprotect_token(protected) == "selftest-token-value"
        core.save_state({"serverUrl": "http://127.0.0.1:9", "token": "selftest-token-value", "uploaded": {}})
        loaded = core.load_state()
        checks["state_roundtrip"] = loaded.get("token") == "selftest-token-value"
        raw = core.state_path().read_text(encoding="utf-8")
        checks["state_has_no_plaintext_token"] = "selftest-token-value" not in raw
        checks["pystray"] = "available" if pystray is not None else "optional-unavailable"
        checks["roots_found"] = len(core.discover_kovaaks_roots([core.state_dir()]))
        checks["ok"] = bool(
            checks["tkinter"] == "ok"
            and checks["token_roundtrip"]
            and checks["state_roundtrip"]
            and checks["state_has_no_plaintext_token"]
        )
        # clean the temporary self-test state
        try:
            core.state_path().unlink(missing_ok=True)
        except Exception:
            pass
    except Exception as exc:
        checks["ok"] = False
        checks["error"] = str(exc)
    print(json.dumps(checks, ensure_ascii=False))
    return 0 if checks.get("ok") else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="AimTracker Sync")
    parser.add_argument("--version", action="version", version=f"{APP_TITLE} {GUI_VERSION}")
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--smoke-gui", action="store_true")
    parser.add_argument("--background", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return run_self_test()
    if tk is None:
        print(
            core.tr(f"Tkinter no está disponible: {_TK_IMPORT_ERROR}", f"Tkinter unavailable: {_TK_IMPORT_ERROR}"),
            file=sys.stderr,
        )
        return 2
    if not args.smoke_gui:
        allowed, mutex_handle = acquire_single_instance()
        if not allowed:
            try:
                root = tk.Tk()
                root.withdraw()
                messagebox.showinfo(
                    APP_TITLE,
                    core.tr(
                        "AimTracker Sync ya está abierto. Busca su icono en la bandeja del sistema.",
                        "AimTracker Sync is already running. Check the system tray.",
                    ),
                )
                root.destroy()
            except Exception:
                pass
            return 0
    else:
        mutex_handle = None
    root = tk.Tk()
    if args.smoke_gui:
        root.withdraw()
    app = SyncApp(root, hidden=bool(args.background), smoke=bool(args.smoke_gui))
    app.run()
    if mutex_handle and os.name == "nt":
        try:
            ctypes.windll.kernel32.CloseHandle(mutex_handle)
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
