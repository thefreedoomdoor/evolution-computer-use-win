# Bundled Chromium runtime notices

This package bundles `chrome-headless-shell` 159.0.8154.112 (revision 1739869, win64) downloaded from:
https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/win64/chrome-headless-shell-win64.zip

Archive SHA-256: 7ad3b156ffc0c19e6cb6ecb2767c00b4d97496425d1792688e1a98bed58e8ccd
Executable SHA-256: 3447dd83b710b350a045daa0590ad126d1923840b6907d3e19b4965982e20c41
Version metadata: https://googlechromelabs.github.io/chrome-for-testing/159.0.8154.112.json

The full upstream license text ships as `LICENSE.headless_shell` next to the executable.
Source code: https://chromium.googlesource.com/chromium/src/ (tag 159.0.8154.112 / revision 1739869).
The runtime is managed only as an isolated plugin subprocess; the system Edge/Chrome is never a prerequisite.
Build trimming: only en-US and zh-CN locales are kept; hyphen-data and accessibility resources were removed.
