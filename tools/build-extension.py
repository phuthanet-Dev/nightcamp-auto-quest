"""Build the shipped bot from the readable source: obfuscate it, then write the published userscript and the
extension's bundled copy, keeping the manifest version in sync.

The readable source (nightcamp-auto-quest.user.js) stays local and is never published. Only the obfuscated output
goes to GitHub, so a person who installs the extension can't easily read the real code.

Run after every change:  python tools/build-extension.py
Then commit + push, and reload the game tab (or the extension card in chrome://extensions).
"""
import json
import pathlib
import re
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / 'nightcamp-auto-quest.user.js'
DIST = ROOT / 'dist'
EXT = ROOT / 'extension'
OBF = ROOT / 'node_modules' / 'javascript-obfuscator' / 'bin' / 'javascript-obfuscator'

# moderate obfuscation: unreadable to a casual reader, but not the slow/fragile settings (control-flow flattening,
# self-defending) that can break a long script or bog the game down
OBF_ARGS = [
    '--compact', 'true',
    '--identifier-names-generator', 'hexadecimal',
    '--rename-globals', 'false',
    '--string-array', 'true',
    '--string-array-encoding', 'base64',
    '--string-array-threshold', '0.75',
    '--split-strings', 'true',
    '--split-strings-chunk-length', '8',
    '--control-flow-flattening', 'false',
    '--self-defending', 'false',
    '--disable-console-output', 'false',
]

BANNER_RE = re.compile(r'^//\s*==UserScript==.*?//\s*==/UserScript==\n', re.S | re.M)


def obfuscate(body: str) -> str:
    """Obfuscate just the script body (no userscript banner — the obfuscator strips comments)."""
    if not OBF.exists():
        print('ไม่เจอ javascript-obfuscator · รัน npm install ก่อน', file=sys.stderr)
        raise SystemExit(1)
    with tempfile.TemporaryDirectory() as d:
        src = pathlib.Path(d) / 'in.js'
        out = pathlib.Path(d) / 'out.js'
        src.write_text(body, encoding='utf-8')
        subprocess.run(['node', str(OBF), str(src), '--output', str(out), *OBF_ARGS], check=True)
        return out.read_text(encoding='utf-8')


def main() -> int:
    code = SRC.read_text(encoding='utf-8')
    m = re.search(r'^//\s*@version\s+([\d.]+)', code, re.M)
    if not m:
        print('ไม่เจอ @version ในสคริปต์', file=sys.stderr)
        return 1
    version = m.group(1)

    # the panel shows AQ_VER: keep it equal to @version (it was a hard-coded v3.87 for ten releases)
    code = re.sub(r"const AQ_VER = '[^']*';", f"const AQ_VER = '{version}';", code)
    SRC.write_text(code, encoding='utf-8')

    banner_match = BANNER_RE.search(code)
    if not banner_match:
        print('ไม่เจอหัว ==UserScript== ในสคริปต์', file=sys.stderr)
        return 1
    banner = banner_match.group(0)
    body = code[banner_match.end():]

    shipped = banner + obfuscate(body)

    DIST.mkdir(exist_ok=True)
    (DIST / 'nightcamp-auto-quest.user.js').write_text(shipped, encoding='utf-8')
    (EXT / 'aq.js').write_text(shipped, encoding='utf-8')

    mf_path = EXT / 'manifest.json'
    mf = json.loads(mf_path.read_text(encoding='utf-8'))
    mf['version'] = version
    mf_path.write_text(json.dumps(mf, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

    print(f'สร้างบอทที่ย่อโค้ดแล้ว v{version} → dist/ และ extension/aq.js')
    return 0


if __name__ == '__main__':
    sys.exit(main())
