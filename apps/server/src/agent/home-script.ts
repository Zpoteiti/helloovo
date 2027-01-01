import { CLOUD_HOME, ENVIRONMENT_ROOTS } from "@helloovo/shared";
// Runs only in the guest. Pass arguments as base64 JSON so names and output
// never become shell fragments. The server never extracts a guest archive.
export const BLOCK_BYTES = 4 * 1024 * 1024;
export const MAX_HOME_ENTRIES = 120_000;
export const HOME_ENV = {
  HOME: CLOUD_HOME, PYTHONUSERBASE: CLOUD_HOME + "/.local", PIP_USER: "1",
  PIP_BREAK_SYSTEM_PACKAGES: "1", PIP_NO_CACHE_DIR: "1", PYTHONDONTWRITEBYTECODE: "1",
  NPM_CONFIG_PREFIX: CLOUD_HOME + "/.local", NPM_CONFIG_CACHE: "/tmp/ovo-npm",
  PATH: CLOUD_HOME + "/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
};

export function homeCommand(params: {
  dir: string; tmp: string; limit: number; action: "start" | "restore" | "pack";
  blocks?: number; toolBlocks?: number; previous?: string; known?: string[]; clean?: boolean;
}) {
  const args = Buffer.from(JSON.stringify({ ...params, environmentRoots: ENVIRONMENT_ROOTS, blockSize: BLOCK_BYTES, maxEntries: MAX_HOME_ENTRIES })).toString("base64");
  return "/usr/bin/python3 -IS - '" + args + "' <<'OVO_HOME_PY'\n" + script + "\nOVO_HOME_PY";
}

const script = String.raw`
import base64, hashlib, json, os, platform, re, shutil, stat, sys, tarfile, zlib
cfg = json.loads(base64.b64decode(sys.argv[1]))
root, stage, limit = cfg['dir'], cfg['tmp'], cfg['limit']
block, max_entries = cfg['blockSize'], cfg['maxEntries']
def require(ok, code=41):
    if not ok: sys.exit(code)
os.umask(0o077)
os.makedirs(root, mode=0o700, exist_ok=True)
require(os.path.realpath(root) == root and os.path.isdir(root))
abi = ':'.join(('v1', sys.platform, os.uname().machine, platform.libc_ver()[1], sys.implementation.cache_tag))
def output(**values):
    print(json.dumps(dict(platform=abi, **values), separators=(',', ':')))
if cfg['action'] == 'start':
    os.mkdir(stage, 0o700)
    output()
    sys.exit(0)

# Preserve venv interpreter links and user-installed CLI shortcuts. Never follow
# them on export or use them as parents on import.
def safe_link(path, dest):
    dst = os.path.normpath(os.path.join(os.path.dirname(path), dest))
    return dst.startswith((root + '/', '/usr/bin/', '/usr/local/bin/', '/bin/'))
# Exclude well-known session and credential stores. This is a path policy,
# not a claim that arbitrary user files can be inspected for every possible key.
excluded = {
    '.cache', '.npm/_cacache', '.ovo/settings.json', '.bash_history', '.zsh_history',
    '.config/gcloud', '.config/gh', '.config/glab-cli', '.config/git/credentials',
    '.aws', '.azure', '.kube', '.docker', '.git-credentials', '.netrc', '.npmrc', '.pypirc',
    '.gnupg', '.config/chromium', '.config/google-chrome', '.mozilla', '.local/share/keyrings',
    '.codex/auth.json', '.claude/.credentials.json', '.gemini/oauth_creds.json', '.gemini/google_accounts.json',
    '.local/share/opencode/auth.json', '.config/huggingface', '.huggingface', '.config/stripe', '.config/op', '.config/rclone',
}
private_roots = frozenset(cfg['environmentRoots'])
def excluded_path(key):
    return key in excluded or (key.startswith('.ssh/') and key != '.ssh/config')
def collect():
    entries, size, digest = [], 0, hashlib.sha256()
    def visit(folder):
        nonlocal size
        for name in sorted(os.listdir(folder)):
            if folder == root and name not in private_roots: continue
            path = folder + '/' + name
            key = os.path.relpath(path, root)
            if excluded_path(key) or name == '__pycache__': continue
            st = os.lstat(path)
            link = os.readlink(path) if stat.S_ISLNK(st.st_mode) else None
            directory = stat.S_ISDIR(st.st_mode)
            if link is not None and not safe_link(path,link): continue
            if not (directory or link or stat.S_ISREG(st.st_mode)): continue
            size += 0 if directory else st.st_size
            require(size <= limit and len(entries) < max_entries, 40)
            entries.append((path, key, st, link))
            digest.update(json.dumps([key, st.st_mode, st.st_size if not directory else 0, st.st_mtime_ns,
                                      st.st_ino, st.st_ctime_ns, link]).encode())
            if directory: visit(path)
    visit(root)
    return entries, size, digest.hexdigest()

# An unattended computer gets only installed programs. Its input stream
# contains no private archive blocks, even in the guest staging directory.
def is_tool(entry):
    path, key, st, link = entry
    if key in ('.local', '.local/lib') or re.fullmatch(r'\.local/lib/python\d+\.\d+', key):
        return stat.S_ISDIR(st.st_mode)
    return bool(re.match(r'\.local/(bin|lib/(node_modules|python\d+\.\d+/site-packages))(/|$)', key))

class Pack:
    def __init__(self):
        self.buf, self.parts = bytearray(), []
        self.known = set(cfg.get('known', []))
    def write(self, data):
        self.buf.extend(data)
        while len(self.buf) >= block: self.flush()
        return len(data)
    def flush(self):
        if not self.buf: return
        data = zlib.compress(self.buf[:block], 1)
        del self.buf[:block]
        digest = hashlib.sha256(data).hexdigest()
        if digest not in self.known:
            with open(stage + '/' + str(len(self.parts)), 'xb') as f: f.write(data)
            self.known.add(digest)
        self.parts.append(digest)
    def build(self, entries):
        with tarfile.open(fileobj=self, mode='w|', format=tarfile.PAX_FORMAT) as archive:
            for path, key, st, link in entries:
                # Path anchors limit how far an insertion can shift future blocks.
                if len(self.buf) >= block // 4 and hashlib.sha256(os.fsencode(key)).digest()[0] < 8: self.flush()
                info = tarfile.TarInfo(key)
                info.mode = st.st_mode & 0o777
                info.mtime = int(st.st_mtime)
                info.pax_headers['OVO.time'] = str(st.st_mtime_ns)
                if link is not None:
                    info.type, info.linkname = tarfile.SYMTYPE, link
                    archive.addfile(info)
                elif stat.S_ISDIR(st.st_mode):
                    info.type = tarfile.DIRTYPE
                    archive.addfile(info)
                else:
                    info.size = st.st_size
                    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
                        require(stat.S_ISREG(os.fstat(f.fileno()).st_mode))
                        archive.addfile(info, f)
        self.flush()

class Unpack:
    def __init__(self, start, end):
        self.data, self.index, self.end = b'', start, end
    def read(self, n):
        if not self.data and self.index < self.end:
            path = stage + '/' + str(self.index)
            with open(path, 'rb') as f:
                unzip = zlib.decompressobj()
                self.data = unzip.decompress(f.read(block + 8192), block + 1)
                require(unzip.eof and not unzip.unused_data and len(self.data) <= block)
            os.remove(path)
            self.index += 1
        data = self.data[:n]
        self.data = self.data[n:]
        return data
    def restore(self):
        total, dirs, links = 0, [], []
        with tarfile.open(mode='r|', fileobj=self) as archive:
            for count, item in enumerate(archive):
                require(count < max_entries and all(n not in ('', '.', '..') for n in item.name.split('/')))
                path = root + '/' + item.name
                require(os.path.realpath(path) == path and not os.path.islink(path))
                total += len(os.fsencode(item.linkname)) if item.issym() else item.size
                require(0 <= item.size and total <= limit, 40)
                if item.isdir():
                    os.makedirs(path, exist_ok=True)
                    dirs.append((path, item))
                elif item.issym():
                    require(safe_link(path, item.linkname))
                    links.append((path, item))
                else:
                    require(item.isfile() and not item.sparse)
                    with archive.extractfile(item) as src, open(path, 'xb') as target:
                        shutil.copyfileobj(src, target)
                    attributes(path, item)
        for path, item in links:
            os.symlink(item.linkname, path)
            attributes(path, item)
        for path, item in reversed(dirs): attributes(path, item)
        require(self.index == self.end and not any(self.data))
def attributes(path, item):
    if not item.issym(): os.chmod(path, item.mode & 0o777)
    time = int(item.pax_headers['OVO.time'])
    os.utime(path, ns=(time, time), follow_symlinks=False)

if cfg['action'] == 'pack':
    try:
        entries, size, digest = collect()
        if digest == cfg.get('previous'):
            output(size=size, digest=digest)
        else:
            os.mkdir(stage, 0o700)
            pack = Pack()
            tools, private = [], []
            for entry in entries: (tools if is_tool(entry) else private).append(entry)
            if tools: pack.build(tools)
            split = len(pack.parts)
            if private: pack.build(private)
            require(collect()[2] == digest, 42)
            output(size=size, digest=digest, parts=pack.parts, toolBlocks=split)
    except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
        sys.exit(42)
else:
    if cfg.get('clean'):
        # Cold instances only. Keep preinstalled defaults out of published snapshots.
        defaults = stage + '/defaults'
        os.mkdir(defaults, 0o700)
        for child in os.listdir(root):
            shutil.move(root + '/' + child, defaults + '/' + child)
    split = cfg.get('toolBlocks', 0)
    require(0 <= split <= cfg['blocks'])
    if split: Unpack(0, split).restore()
    if cfg['blocks'] > split: Unpack(split, cfg['blocks']).restore()
    # Older encrypted snapshots could hold arbitrary files. Keep these private,
    # without overwriting ordinary files or activating old scripts.
    legacy = [n for n in os.listdir(root) if n not in private_roots] if cfg.get('clean') else []
    if legacy:
        target = root
        for seg in ['.local','share','ovo','recovered-home']:
            target += '/' + seg
            require(os.path.realpath(target) == target and not os.path.islink(target))
            os.makedirs(target, mode=0o700, exist_ok=True)
        for name in legacy:
            dest = target + '/' + name
            if os.path.lexists(dest):
                import tempfile
                dest = tempfile.mkdtemp(dir=target) + '/' + name
            os.rename(root + '/' + name, dest)
    _, size, digest = collect()
    output(size=size, digest=digest)
`;
