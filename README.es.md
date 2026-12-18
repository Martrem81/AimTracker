# AimTracker

**¿Cómo empiezas antes de calentar?** Sigue el primer intento válido sin confundirlo con tu récord. Consulta qué ejercicios completaste esta semana, cuáles faltan y en qué días hay información insuficiente. Puedes entrenar por tu cuenta o gestionar rutinas distintas para cada persona.

[English](README.md) · [Guía de instalación, uso y desarrollo](docs/guide.md) · [Seguridad](SECURITY.md)

![Progreso con datos ficticios](docs/screenshots/progress-es.png)

## Instalación desde fuentes en Windows x64

1. Instala Python 3.12 y Node.js 24 con npm. Comprueba en una consola nueva que funcionan `python --version` y `npm --version`.
2. Extrae las fuentes en una carpeta nueva con permisos de escritura. Abre **Start_AimTracker.bat**. La primera ejecución necesita Internet para instalar dependencias y compilar la interfaz.
3. Deja la consola abierta y visita http://127.0.0.1:18971. Prueba la demo o importa tus archivos CSV y PERF locales de KovaaK’s. Cierra con Ctrl+C.

## Entrenamiento individual y de equipo

Los datos se guardan localmente. Tras la instalación puedes entrenar sin conexión, sin cuenta y sin abrir el juego.

- Revisa intentos por día y escenario, medias móviles, objetivos e informe semanal.
- Empieza con 15 ejercicios o elige otra cantidad. Reutiliza plantillas y compara ejercicios comunes.
- Una selección parcial no garantiza el primer intento real. Comprueba la cobertura y, si falta el identificador de revisión, verifica manualmente que los ajustes coincidan.

**Exporta JSON antes de borrar datos del navegador.** El espacio se guarda en el mismo perfil de navegador en http://127.0.0.1:18971. El CSV sirve para análisis. El receptor y el cliente opcionales requieren las fuentes y tienen almacenamiento aparte. Consulta la [guía](docs/guide.md).

Versión 0.1.0-rc.1. [Licencia MIT](LICENSE) · Copyright (c) 2026 Martrem. Proyecto independiente sin afiliación con proveedores. [Avisos](THIRD_PARTY_NOTICES.md) · [Cambios](CHANGELOG.md) · [Contribuciones](CONTRIBUTING.md).
