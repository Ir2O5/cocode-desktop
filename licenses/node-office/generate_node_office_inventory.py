#!/usr/bin/env python3
"""Generate a distributable register of locked npm components and upstream notices.
Requires Python 3.9+ and PyYAML. Does not execute packages or extract tarballs to disk.
"""
import argparse
import base64
from collections import Counter, defaultdict
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import tarfile
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler
import yaml

LEGAL_NAME = re.compile(r'^(?:licen[cs]e|unlicen[cs]e|copying|notice|copyright(?:notice)?|authors?|credits|patents?|acknowledg(?:e)?ments?|third[ _.-]party)(?:[._ -]|$)|(?:^|[._ -])(?:licen[cs]es?|notices?)(?:[._ -]|$)', re.I)
LICENSE_NAME = re.compile(r'^(?:licen[cs]e|unlicen[cs]e|copying)(?:[._ -]|$)', re.I)
ARTIFACTS = ('NODE-OFFICE-INVENTORY.md', 'NODE-OFFICE-LICENSES.txt', 'NODE-OFFICE-EVIDENCE.json')


def read_json(path):
    return json.loads(path.read_bytes())


def sha(data):
    return hashlib.sha256(data).hexdigest()


def lock_path_name(path):
    return path.rsplit('node_modules/', 1)[-1]


def npm_closure(pkgs, manifest):
    def resolve(parent, name):
        base = PurePosixPath(parent)
        for ancestor in [base, *base.parents]:
            if ancestor.name == 'node_modules':
                continue
            key = str(ancestor / 'node_modules' / name)
            if key in pkgs:
                return key
        raise ValueError(f'Missing lock edge: {parent} -> {name}')
    queue = [(resolve('', n), False) for n in manifest['dependencies']]
    seen = set()
    while queue:
        key, optional = queue.pop()
        if (key, optional) in seen:
            continue
        seen.add((key, optional))
        node = pkgs[key]
        for field in ('dependencies', 'optionalDependencies'):
            for child in node.get(field, {}):
                queue.append((resolve(key, child), optional or field == 'optionalDependencies'))
        if node.get('peerDependencies'):
            raise ValueError(f'Review peer dependency semantics: {key}')
    required = {k for k, opt in seen if not opt}
    optional = {k for k, _ in seen} - required
    if required | optional != {k for k, v in pkgs.items() if k and not v.get('dev')}:
        raise ValueError('Office production closure differs from the lock path list')
    if optional != {k for k, v in pkgs.items() if v.get('optional') and not v.get('dev')}:
        raise ValueError('Office lock optional flags and dependency traversal disagree')
    return required, optional


def pnpm_closure(lock, roots):
    seen = {}
    queue = list(roots.items())
    while queue:
        name, ref = queue.pop()
        key = name + '@' + ref
        if key in seen:
            continue
        seen[key] = (name, ref.split('(', 1)[0])
        snap = lock['snapshots'][key]
        queue += list(snap.get('dependencies', {}).items()) + list(snap.get('optionalDependencies', {}).items())
    return sorted(seen.values())


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError('Registry redirect refused')


def remote_scan(meta, name):
    url = urlsplit(meta['resolved'])
    if (url.scheme, url.netloc) != ('https', 'registry.npmjs.org') or url.query or url.fragment:
        raise ValueError('Only a public, uncredentialed npm registry tarball may be read')
    with build_opener(NoRedirect()).open(meta['resolved'], timeout=25) as res:
        raw = res.read(8 * 1024 * 1024 + 1)
    if len(raw) > 8 * 1024 * 1024:
        raise ValueError('Tarball exceeds inspection limit')
    mode, digest = meta['integrity'].split('-', 1)
    if mode not in ('sha256', 'sha384', 'sha512') or base64.b64encode(hashlib.new(mode, raw).digest()).decode() != digest:
        raise ValueError(f'Registry integrity mismatch for {name}')
    with tarfile.open(fileobj=io.BytesIO(raw), mode='r:gz') as package:
        pkg = json.load(package.extractfile('package/package.json'))
        if (pkg['name'], pkg['version']) != (name, meta['version']):
            raise ValueError('Tarball identity mismatch')
        candidates = []
        for item in package:
            if not item.isfile() or item.size > 3 * 1024 * 1024:
                continue
            parts = PurePosixPath(item.name).parts
            if not parts or parts[0] != 'package' or '..' in parts:
                raise ValueError('Unsafe tar member')
            if len(parts) == 2 and LEGAL_NAME.search(parts[-1]):
                candidates.append((item.name, package.extractfile(item).read()))
            elif len(parts) == 2 and re.match(r'^readme(?:[._ -]|$)', parts[-1], re.I):
                data = package.extractfile(item).read()
                header = re.search(rb'(?im)^#{1,6}\s+licen[cs]e[ \t]*\r?$', data)
                if header:
                    body = data[header.start():]
                    next_header = re.search(rb'(?m)^#{1,6}[ \t]+\S', body[header.end()-header.start():])
                    if next_header:
                        body = body[:header.end()-header.start()+next_header.start()]
                    if has_terms(body, 'MIT'):
                        candidates.append((item.name+'#License', body))
        return candidates


def has_terms(data, declared):
    t = ' '.join(data.decode('utf-8-sig', errors='replace').lower().split())
    if declared in ('MIT', 'MIT/X11', '(MIT OR GPL-3.0-or-later)', '(MIT AND Zlib)'):
        return all(x in t for x in ('copyright', 'permission is hereby granted', 'the software', 'without warranty', 'liab'))
    if declared == 'ISC':
        return all(x in t for x in ('permission', 'use', 'liab', 'warrant'))
    if declared and declared.startswith('BSD'):
        return all(x in t for x in ('redistribution', 'binary', 'liab', 'warrant'))
    if declared == 'Apache-2.0':
        return all(x in t for x in ('apache license', 'version 2.0', 'end of terms and conditions'))
    if declared == 'Unlicense':
        return all(x in t for x in ('free and unencumbered', 'public domain', 'without warranty'))
    if declared == '0BSD':
        return all(x in t for x in ('permission', 'without fee', 'warrant', 'damages'))
    return False


def legal_files(base, recursive=True):
    for folder, dirs, files in os.walk(base):
        dirs[:] = sorted(d for d in dirs if d not in ('node_modules', '.git') and recursive)
        for f in sorted(files):
            path = Path(folder) / f
            if LEGAL_NAME.search(f) and path.is_file() and not path.is_symlink():
                yield path


def check_package(base, name, version):
    meta = read_json(base/'package.json')
    if (meta['name'], meta['version']) != (name, version):
        raise ValueError(f'Installed version drift: {name}@{version}')
    return meta


def notice_blocks(file, tokens):
    raw = file.read_bytes()
    blocks = list(re.finditer(rb'/\*[\s\S]*?\*/', raw))
    for needle in tokens:
        selected = [m for m in blocks if needle in m.group() and len(m.group()) <= 7500]
        if len(selected) != 1:
            raise ValueError(f'Expected one upstream notice in {file.name}: {needle!r}')
        yield selected[0].group()


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--root', type=Path, required=True, help='CoCode desktop project')
    ap.add_argument('--out-dir', type=Path, required=True, help='directory with no existing generated files')
    ap.add_argument('--registry', action='store_true', help='GET exact official lock tarballs only when installed evidence is missing')
    a = ap.parse_args(); root = a.root.resolve(); out = a.out_dir
    if any((out/f).exists() or (out/f).is_symlink() for f in ARTIFACTS):
        ap.error('Use a fresh output directory; existing deliverables are never replaced.')
    inputs = ['package.json','pnpm-lock.yaml','office-runtime/package.json','office-runtime/package-lock.json',
              'office-runtime/prune.cjs','scripts/release/prepare-editor.cjs','licenses/NOTICE.md']
    hashes = {f:sha((root/f).read_bytes()) for f in inputs}
    manifest = read_json(root/'package.json'); plock = yaml.safe_load((root/'pnpm-lock.yaml').read_bytes())
    imp = plock['importers']['.']; office = read_json(root/'office-runtime/package.json')
    p = read_json(root/'office-runtime/package-lock.json')['packages']
    if p['']['dependencies'] != office['dependencies']:
        raise ValueError('Office direct dependency ranges drifted')
    for field in ('dependencies','devDependencies'):
        if manifest[field] != {n:m['specifier'] for n,m in imp[field].items()}:
            raise ValueError('Root dependency ranges drifted: '+field)
    required, optional = npm_closure(p, office)
    rows = []; blobs = {}; registry = []; groups = defaultdict(list)

    def add(row, src, raw, role):
        dig = sha(raw); blobs[dig] = raw; row['evidence'].append({'source':src, 'role':role, 'sha256':dig})

    def entry(scope,n,v,loc,lic):
        row = {'scope':scope,'name':n,'version':v,'locations':loc,'declaration':lic,'evidence':[]};rows.append(row);return row

    def add_local(row, base, recursive=True):
        for file in legal_files(base, recursive):
            name = file.relative_to(base).as_posix(); data = file.read_bytes()
            main_license = '/' not in name and LICENSE_NAME.search(name) and has_terms(data,row['declaration'])
            add(row,file.relative_to(root).as_posix(),data,'package license' if main_license else 'additional upstream text')

    def add_pnpm(scope, n, v):
        base = root/'node_modules/.pnpm'/(n.replace('/','+')+'@'+v)/'node_modules'/n
        if not base.is_dir(): base = root/'node_modules'/n  # direct dependency with peer-qualified store path
        m = check_package(base,n,v); row = entry(scope,n,v,[base.relative_to(root).as_posix()],m.get('license'))
        add_local(row,base,recursive=scope!='electron');return row

    prod_roots = {n:m['version'] for n,m in imp['dependencies'].items()}
    editor_roots = {n:m['version'] for n,m in imp['devDependencies'].items() if n.startswith(('@codemirror/','@lezer/')) or n=='codemirror'}
    for scope, roots in [('desktop',prod_roots),('editor',editor_roots)]:
        for n,v in pnpm_closure(plock,roots): add_pnpm(scope,n,v)
    ver = imp['devDependencies']['electron']['version'].split('(',1)[0]; electron = add_pnpm('electron','electron',ver)
    electron_dir = root/'node_modules/electron/dist'; local_platform = None
    if electron_dir.is_dir():
        if (electron_dir/'version').read_text().strip() != ver: raise ValueError('Electron binary version mismatch')
        add(electron,'node_modules/electron/dist/LICENSE',(electron_dir/'LICENSE').read_bytes(),'local Electron distribution license')
        chromium = electron_dir/'LICENSES.chromium.html'; local_platform = {
            'source':'node_modules/electron/dist/LICENSES.chromium.html', 'bytes':chromium.stat().st_size,
            'sha256':sha(chromium.read_bytes()), 'distribution':'macOS' if (electron_dir/'Electron.app').is_dir() else 'local platform',
            'copied':False}
    for k in sorted(required|optional): groups[(lock_path_name(k),p[k]['version'],k in optional)].append(k)
    for (n,v,opt),paths in sorted(groups.items()):
        m = p[paths[0]]; loc = ['office-runtime/'+k for k in paths]
        row = entry('office-optional' if opt else 'office',n,v,loc,m.get('license'))
        row['direct'] = 'node_modules/'+n in paths and n in office['dependencies']
        row['integrity'] = m['integrity']; row['installed'] = []
        for k in paths:
            base=root/'office-runtime'/k
            if (p[k].get('license'),p[k]['integrity']) != (m.get('license'),m['integrity']): raise ValueError('Inconsistent duplicate record')
            if not (base/'package.json').is_file():
                if not opt: raise ValueError('Missing required Office package: '+k)
                continue
            installed=check_package(base,n,v); row['installed'].append(base.relative_to(root).as_posix())
            if installed.get('license') != m.get('license'): raise ValueError('Office license metadata mismatch: '+n)
            add_local(row,base)
        if (not opt or row['installed']) and not any(x['role']=='package license' for x in row['evidence']) and a.registry:
            matches = remote_scan(m,n); source=f'npm:{n}@{v}/'
            registry.append({'name':n,'version':v,'tarball_integrity':m['integrity'],'registry':'registry.npmjs.org','recovered_members':[member for member,_ in matches]})
            for member,raw in matches:
                add(row,source+member,raw,'package license' if has_terms(raw,row['declaration']) else 'additional upstream text')
        if opt and not row['installed']: continue
        base = root/loc[0]
        if (n,v)==('pako','1.0.11'):
            marker=b'// 3. This notice may not be removed or altered from any source distribution.'
            for f in sorted((base/'lib/zlib').glob('*.js')):
                data=f.read_bytes(); start=data.index(b'// (C)'); end=data.index(marker,start)+len(marker)
                add(row,f.relative_to(root).as_posix()+'#Zlib-header',data[start:end],'additional Zlib terms')
        supplements = {
            ('@pdf-lib/standard-fonts','1.0.0'):{'lib/utils.js':[b'base64-arraybuffer']},
            ('jszip','3.10.2'):{'vendor/FileSaver.js':[b'License: X11/MIT']},
            ('pdfjs-dist','4.10.38'):{'legacy/build/pdf.mjs':[b'@licstart'], 'legacy/build/pdf.worker.mjs':[b'@licstart']},
            ('docx','9.13.0'):{'dist/index.cjs':[b'The buffer module from node.js']},
            ('pptxgenjs','3.12.0'):{'dist/pptxgen.cjs.js':[b'Copyright (c) Microsoft Corporation.',b'Copyright 2013 Ziv Barber']}}
        for path, needles in supplements.get((n,v),{}).items():
            f=base/path
            for i,raw in enumerate(notice_blocks(f,needles),1):
                add(row,f.relative_to(root).as_posix()+f'#notice-{i}',raw,'embedded attribution')

    # Detect packages that would be distributed by the Office extraResources glob but are outside the lock.
    actual=set()
    def installed_at(nm):
        for d in nm.iterdir():
            if d.name.startswith('.') or not d.is_dir(): continue
            for base in (sorted(d.iterdir()) if d.name.startswith('@') else [d]):
                if (base/'package.json').is_file():
                    actual.add(base.relative_to(root/'office-runtime').as_posix())
                    if (base/'node_modules').is_dir(): installed_at(base/'node_modules')
    installed_at(root/'office-runtime/node_modules')
    if actual-(required|optional): raise ValueError('Unexpected untracked installed Office package(s)')
    def status(r):
        if r['scope']=='office-optional' and not r.get('installed'): return 'optional-absent'
        if not r['declaration']: return 'no-declaration'
        if not any(x['role']=='package license' for x in r['evidence']): return 'no-license-text'
        if r['declaration']=='(MIT AND Zlib)' and not any(x['role']=='additional Zlib terms' for x in r['evidence']): return 'incomplete-compound'
        return 'package-terms-found'
    labels={'optional-absent':'可选、未安装','no-declaration':'未找到授权声明或全文','no-license-text':'仅声明、缺全文','incomplete-compound':'复合条款不全','package-terms-found':'有包级条款原文'}
    for r in rows:r['status']=status(r)
    evidence=defaultdict(list)
    for r in rows:
        for e in r['evidence']:evidence[e['sha256']].append(e['source'])
    bundle=bytearray(b'CoCode | Third-party license and notice source texts\nExact source bytes; repeated identical text is listed once. See NODE-OFFICE-EVIDENCE.json for all source locations and byte ranges.\n')
    positions={}
    for dig in sorted(blobs):
        data=blobs[dig]; origin=sorted(set(evidence[dig]))[0]
        bundle.extend(f'\n===== SHA256 {dig} | {origin} | {len(data)} bytes =====\n'.encode());positions[dig]={'offset':len(bundle),'bytes':len(data)};bundle.extend(data);bundle.extend(b'\n')
    evidence_json={'format':1,'project_version':manifest['version'],'inputs_sha256':hashes,'registry_fallback':registry,'electron_local_chromium':local_platform,
                   'archive':{'file':ARTIFACTS[1],'sha256':sha(bundle),'objects':positions},'packages':rows}
    md=['# CoCode 桌面端 Node 与 Office 依赖许可核对', '', f"**核对对象：CoCode {manifest['version']} 的指定锁文件及本地安装树。** 这是包级证据及已识别的嵌入声明，不是对整个产品的授权结论。", '',
        '按同一名称与版本汇总；npm 重复安装路径全部保留在证据索引。所谓“有包级条款原文”只表示已找到并保存与声明相符的包级授权文本，不代表已排除包内所有独立版权、资源或转换来源。未从其他版本、通用模板或作者字段推定授权。', '',
        '- [原文合集](NODE-OFFICE-LICENSES.txt)：逐字节保留上游版权、免责条款和附加声明；相同内容按 SHA-256 去重。',
        '- [证据索引](NODE-OFFICE-EVIDENCE.json)：锁文件/材料哈希、安装路径、来源、局部原文范围标识和合集内字节偏移。',
        '- [生成工具](generate_node_office_inventory.py)：需 Python 3.9+、PyYAML 与匹配的安装树。`python3 generate_node_office_inventory.py --root <项目根目录> --out-dir <新目录> --registry`；只读取缺全文的精确 npm 锁定 tarball，验证完整性，不执行依赖脚本。去掉 `--registry` 可完全离线，未恢复的原文将列为缺口。', '', '## 覆盖与边界','',
        f"- 桌面根生产入口 {len(prod_roots)} 个，锁定依赖闭包 {sum(r['scope']=='desktop' for r in rows)} 个；编辑器 {len(editor_roots)} 个直接开发依赖的保守闭包 {sum(r['scope']=='editor' for r in rows)} 个。编辑器构建脚本按 esbuild 实际输入另外生成 `src/renderer/vendor/text-editor/LICENSES.txt`；闭包含可能被 tree-shaking 去除的项目，不等同于实际 bundle 组成。", 
        f"- Office 有 {len(office['dependencies'])} 个直接依赖、{len(required)} 个必需锁路径（{sum(r['scope']=='office' for r in rows)} 种名称/版本）、{len(optional)} 个可选锁路径。本地实测有 {len(actual&required)} 个必需、{len(actual&optional)} 个可选路径；未发现锁外安装包。`office:install` 使用 `--omit=optional`。台账证明的是本地安装树，不是签名安装包的文件清单。",
        '- `electron` 虽列于开发依赖，实际分发的 Electron/Chromium 二进制另有其许可证；本表仅归档 Electron npm/本机发行版 MIT 文本，不把 Chromium 算为 MIT。esbuild 和 electron-builder 作为构建工具，不作为已分发的 JS 组件纳入。',
        '- 此清单不覆盖其他编程语言、按需下载、语音模型、手工 vendoring、账号/服务端、平台签名包或整个 Electron 装载链。对真实发行包仍须独立复核，不能凭开发机文件推定发行内容。','', '## 需处理的缺口','']
    missing=[r for r in rows if r['status'] not in ('optional-absent','package-terms-found')]
    for r in missing:
        declaration=r['declaration'] or '无声明';md.append(f"- `{r['name']}@{r['version']}` — {labels[r['status']]}（{declaration}）。须取得与该版本可追溯的权利人文本，或替换/确认排除后再分发。")
    if not missing:md.append('- 所核包级主许可均找到；以下嵌入与平台边界仍适用。')
    md += ['', '元数据声明不替代上游版权行或授权文本。`buffers` 不能因同一作者的其他模块使用 MIT 就推定为 MIT。即使包内只剩元数据（如 `https` 和嵌套的旧版 `undici-types`），是否确实不分发其实现仍需按最终工件判定。', '', '## 特殊条款与修订', '',
           '- `jszip` 的上游整份 MIT/GPL 双许可文本均保留；当前项目 NOTICE 已选择 MIT，不因此将整套产品描述为 GPL。其 `vendor/FileSaver.js` 另含 X11/MIT 及 Eli Grey 署名，并指向单独的 LICENSE.md；本表仅收录该头部，**未把 JSZip 自己的 MIT 文本冒充该文件的完整授权**。',
           '- `pako` 声明 **MIT AND Zlib**，不是二选一；根 LICENSE 只含 MIT，本合集还收录 `lib/zlib/*.js` 内带署名、三项限制的 Zlib 头部。保留源代码里的原声明。',
           '- `pdfjs-dist` 包级 Apache-2.0 并不覆盖所有资源。保留 `cmaps/LICENSE`（Adobe）、`standard_fonts/LICENSE_FOXIT`（PDFium）、`standard_fonts/LICENSE_LIBERATION`（SIL OFL 1.1，含保留字体名）、Mozilla 文件头。不能用一行“Apache-2.0”统括字库。',
           '- `duck` 的 manifest 只写 BSD，但包内原文列出两条再分发条件；清单沿用上游原始声明。`big-integer` 声明 Unlicense、`tslib` 声明 0BSD，后者另有 `CopyrightNotice.txt`；均逐字保留。',
           '- `pptxgenjs` 另含 Microsoft 声明及 OfficeGen/Ziv Barber 的署名与许可；`@pdf-lib/standard-fonts` 的 base64-arraybuffer 辅助代码有独立 MIT 署名，当前只有来源头、没有该嵌入版本的单独权利人全文。docx 的浏览器 buffer 头部亦保留。建议继续逐份核查预捆绑模块、字体与资产变体，勿只按 package.json 判断。',
           '- cfb（Apache-2.0）及 zod（MIT）分别是 Office 和桌面的直接依赖。许可证标识不代表裁剪后的每个包目录都有完整条款；README-only 许可证和独立版权行也应保留。',
           '- Office 裁剪会去掉顶层 `@types` 和部分构建目录；本次调整保留常规 README、许可文件。旧安装树不因脚本调整而恢复原文。若未来导入 canvas 可选依赖，必须另审对应平台二进制和原生随附材料。', '', '## Electron 平台复核', '']
    if local_platform:
        md.append(f"本机 {local_platform['distribution']} 发行目录已核到 `dist/LICENSE` 及 `dist/LICENSES.chromium.html`；Chromium 清单为 {local_platform['bytes']:,} 字节，SHA-256 `{local_platform['sha256']}`。本合集不复制整份 HTML。对每个实际分发平台和架构，应保留其**自身发行包**的 Chromium attribution 清单和 Electron LICENSE，并核验最终安装包。")
    else: md.append('本机没有 Electron dist 目录；请按真实平台发行包核查 LICENSE 与 Chromium attribution。')
    md += ['', '## 锁定组件', '', '| 范围 | 组件及锁定版本 | 原始声明 | 路径数 | 结论 |','|---|---|---|---:|---|']
    scopes={'desktop':'桌面生产','editor':'编辑器候选','electron':'Electron','office':'Office','office-optional':'Office 可选'}
    for r in rows:
        scope=scopes[r['scope']]+('（直接）' if r.get('direct') else '')
        md.append(f"| {scope} | `{r['name']}@{r['version']}` | {r['declaration'] or '—'} | {len(r['locations'])} | {labels[r['status']]} |")
    md += ['', '## 输入校验','', '| 文件 | SHA-256 |','|---|---|']+[f'| `{f}` | `{h}` |' for f,h in hashes.items()]
    data=[('\n'.join(md)+'\n').encode(),bytes(bundle),(json.dumps(evidence_json,ensure_ascii=False,indent=2)+'\n').encode()]
    out.mkdir(parents=True,exist_ok=True)
    for name,content in zip(ARTIFACTS,data):
        with (out/name).open('xb') as f: f.write(content)
    print(f'{len(rows)} package records; {len(blobs)} unique texts; {len(missing)} package-level gaps; {len(registry)} verified public tarballs.')


if __name__=='__main__':
    main()
