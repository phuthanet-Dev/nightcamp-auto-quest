"""Copy the userscript into extension/aq.js and sync the manifest version with its @version.

Run after every change to nightcamp-auto-quest.user.js:  python tools/build-extension.py
Then press the reload button on the extension in chrome://extensions (or just reload the game tab).
"""
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / 'nightcamp-auto-quest.user.js'
EXT = ROOT / 'extension'


def main() -> int:
    code = SRC.read_text(encoding='utf-8')
    m = re.search(r'^//\s*@version\s+([\d.]+)', code, re.M)
    if not m:
        print('ไม่เจอ @version ในสคริปต์', file=sys.stderr)
        return 1
    version = m.group(1)
    (EXT / 'aq.js').write_text(code, encoding='utf-8')
    mf_path = EXT / 'manifest.json'
    mf = json.loads(mf_path.read_text(encoding='utf-8'))
    mf['version'] = version
    mf_path.write_text(json.dumps(mf, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'สร้างส่วนขยาย v{version} แล้วที่ {EXT}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
