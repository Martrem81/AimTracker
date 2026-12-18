# Contributing to AimTracker

By submitting a contribution you agree to license it under the [MIT License](LICENSE). Submit only work you have the right to share and identify any third-party material.

## Reproduce a problem

1. Start with a disposable profile and a fresh data directory. Use the development instructions in the [development guide](docs/guide.md).
2. Create invented scenarios, profiles and timestamps. Use a temporary folder with synthetic results. Keep Steam discovery away from personal installations during tests.
3. Record the app version, operating system, interface language, time zone, expected result and actual result. Mention whether the problem survives a restart.
4. Read [SECURITY.md](SECURITY.md) before describing a privacy or security problem.

## Prepare a small change

- Keep the original attempt history intact. Show uncertain coverage explicitly. Explain any change to daily boundaries, deduplication or eligibility.
- Compare scores only within compatible scenarios. For a metrics change, include a worked example and test the empty, incomplete and late-arrival cases.
- Update English and Spanish copy together. Check keyboard navigation, focus, narrow windows, date formats and long labels.
- Document new dependencies, their source and licenses, and any new file or network access. Preserve attribution. Use original examples and artwork.
- For storage changes, verify export, restoration into a clean profile, rejection of malformed input and restart. Document migration and recovery steps.
- Include the actual commands run, outcomes and any skipped checks. Keep generated data, build products, credentials and raw player recordings out of the patch.
