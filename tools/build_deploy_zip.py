#!/usr/bin/env python3
"""构建或校验与当前仓库源码逐字节一致的纯静态部署包 oi-radar-deploy.zip。

边界说明：
- oi-radar-deploy.zip 仅收录纯静态站点运行文件、vendor 依赖、离线快照 JSON 与根目录采集脚本；
- 仓库专用的开发/运维与质量门禁目录（tools/、.github/、*.test.js、requirements.txt）仅保留在 Git 仓库中，不打入线上静态部署包。
"""
import argparse
from html.parser import HTMLParser
from pathlib import Path
import re
import sys
import zipfile

ROOT = Path(__file__).resolve().parent.parent

TEXT_EXTS = {'.html', '.js', '.css', '.py', '.md', '.json', '.txt', '.svg', '.webmanifest', '.yml', '.yaml', '.service', '.timer', '.sh'}
EXCLUDE_NAMES = {'oi-radar-deploy.zip', 'sw.js', '.cg-buildid', '.DS_Store', 'requirements.txt'}


class RefParser(HTMLParser):
    """提取 index.html 中引用的全部本地静态资源路径。"""
    def __init__(self):
        super().__init__()
        self.refs = []

    def handle_starttag(self, tag, attrs):
        d = dict(attrs)
        if tag == 'script' and d.get('src'):
            self.refs.append(d['src'])
        elif tag == 'link' and d.get('href'):
            self.refs.append(d['href'])


def normalize_lf(root: Path, rel_files=None):
    """确保所有纳入部署包的文本资源统一使用 LF 换行，杜绝 Windows CRLF 与 Git 索引 / Linux 校验不一致。"""
    targets = rel_files if rel_files is not None else ['index.html', 'vendor/LIGHTWEIGHT-CHARTS-LICENSE.txt']
    for rel in targets:
        fp = root / rel
        if fp.is_file() and fp.suffix.lower() in TEXT_EXTS:
            raw = fp.read_bytes()
            if b'\r\n' in raw:
                fp.write_bytes(raw.replace(b'\r\n', b'\n'))


def collect_deploy_files(root: Path):
    """收集线上运行与部署所需的全部追踪文件（不含测试文件与已废弃 sw.js）。"""
    parser = RefParser()
    parser.feed((root / 'index.html').read_text(encoding='utf8'))
    required = {'index.html', 'DEPLOY.md', 'vendor/lightweight-charts.standalone.production.js'}
    for ref in parser.refs:
        if not re.match(r'^https?://', ref):
            required.add(ref.split('?')[0])

    files = set()
    for rel in required:
        fp = root / rel
        if not fp.exists():
            raise FileNotFoundError(f'缺少必要前端依赖文件: {rel}')
        files.add(rel)

    for p in sorted(root.iterdir()):
        if not p.is_file() or p.name in EXCLUDE_NAMES or p.name.startswith('.'):
            continue
        if p.name.endswith('.test.js'):
            continue
        if p.suffix.lower() in {'.html', '.js', '.css', '.json', '.webmanifest', '.png', '.svg', '.ico', '.md', '.py'}:
            files.add(p.name)

    vendor_dir = root / 'vendor'
    if vendor_dir.is_dir():
        for p in sorted(vendor_dir.rglob('*')):
            if p.is_file():
                files.add(p.relative_to(root).as_posix())

    return sorted(files)


def build_zip(root: Path, out_zip: Path):
    files = collect_deploy_files(root)
    normalize_lf(root, files)
    tmp_zip = out_zip.with_suffix('.zip.tmp')
    with zipfile.ZipFile(tmp_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel in files:
            src = root / rel
            info = zipfile.ZipInfo(rel, date_time=(2026, 12, 6, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, src.read_bytes())
    tmp_zip.replace(out_zip)
    return files


def verify_zip(root: Path, out_zip: Path):
    if not out_zip.exists():
        raise RuntimeError(f'{out_zip} 不存在')
    expected = set(collect_deploy_files(root))
    with zipfile.ZipFile(out_zip, 'r') as zf:
        names = set(zf.namelist())
        if 'sw.js' in names:
            raise RuntimeError('部署包内仍残留已下线的 sw.js')
        missing = sorted(expected - names)
        if missing:
            raise RuntimeError(f'部署包缺少依赖: {missing}')
        mismatched = []
        crlf_files = []
        for n in sorted(names):
            fp = root / n
            zbytes = zf.read(n)
            if not fp.exists() or fp.read_bytes() != zbytes:
                mismatched.append(n)
            if Path(n).suffix.lower() in TEXT_EXTS and b'\r\n' in zbytes:
                crlf_files.append(n)
        if mismatched:
            raise RuntimeError(f'部署包与当前源码字节不一致: {mismatched}')
        if crlf_files:
            raise RuntimeError(f'部署包文本文件残留 CRLF 换行: {crlf_files}')
    return len(names)


def main():
    ap = argparse.ArgumentParser(description='构建或校验静态部署压缩包 oi-radar-deploy.zip')
    ap.add_argument('--output', default=str(ROOT / 'oi-radar-deploy.zip'), help='输出 ZIP 路径')
    ap.add_argument('--verify-only', action='store_true', help='仅校验现有 ZIP 是否与当前源码完全一致')
    args = ap.parse_args()

    out_zip = Path(args.output)
    if not args.verify_only:
        built = build_zip(ROOT, out_zip)
        cnt = verify_zip(ROOT, out_zip)
        print(f'已构建并通过逐字节校验: {out_zip.name} ({cnt} 个文件, {out_zip.stat().st_size:,} bytes)')
        return 0
    cnt = verify_zip(ROOT, out_zip)
    print(f'校验通过: {out_zip.name} ({cnt} 个文件与当前源码 100% 同步)')
    return 0


if __name__ == '__main__':
    sys.exit(main())
