import { sha256Hex } from "../lib/crypto.js";
import type { SandboxInstance } from "./sandbox.js";

/**
 * A terminal may be editing a warm file while we fetch remote changes. Stage
 * the replacement first. Walk only real directories and check the expected
 * bytes immediately before unlink/rename. Never follow user-created links.
 */
const applyPatch = String.raw`# ovo-safe-reconcile
import sys, os, base64, json, hashlib, stat, errno
mount, rel, old, tmp, wanted = json.loads(base64.b64decode(sys.argv[1]))
parts = rel.split('/')
if not parts or any(p in ('', '.', '..') for p in parts): sys.exit(42)
directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
def apply():
    try:
        root = os.open('/', directory)
        for name in mount.strip('/').split('/'):
            child = os.open(name, directory, dir_fd=root)
            os.close(root)
            root = child
        for name in parts[:-1]:
            if tmp:
                try: os.mkdir(name, 0o700, dir_fd=root)
                except FileExistsError: pass
            child = os.open(name, directory, dir_fd=root)
            os.close(root)
            root = child
    except FileNotFoundError:
        return not tmp
    name = parts[-1]
    staged = None
    try:
        if tmp:
            candidate = '.sync-' + os.path.basename(tmp)
            source = os.open(tmp, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(source, 'rb') as src:
                meta = os.fstat(source)
                if not stat.S_ISREG(meta.st_mode) or meta.st_size > 104857600: return False
                fd = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=root)
                staged = candidate
                with os.fdopen(fd, 'wb') as dst:
                    digest = hashlib.sha256()
                    for chunk in iter(lambda: src.read(65536), b''):
                        if dst.tell() + len(chunk) > meta.st_size: return False
                        digest.update(chunk)
                        dst.write(chunk)
                    if digest.hexdigest() != wanted: return False
        try:
            meta = os.stat(name, dir_fd=root, follow_symlinks=False)
        except FileNotFoundError:
            if tmp:
                if old is not None: return False
                os.link(staged, name, src_dir_fd=root, dst_dir_fd=root)
            return True
        if old is None or not stat.S_ISREG(meta.st_mode) or meta.st_size > 104857600: return False
        with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root), 'rb') as f:
            opened = os.fstat(f.fileno())
            def changed(st):
                return (st.st_dev, st.st_ino, st.st_ctime_ns, st.st_size) != (meta.st_dev, meta.st_ino, meta.st_ctime_ns, meta.st_size)
            if changed(opened): return False
            digest = hashlib.sha256()
            for chunk in iter(lambda: f.read(65536), b''): digest.update(chunk)
            after = os.stat(name, dir_fd=root, follow_symlinks=False)
            if digest.hexdigest() != old or changed(after) or changed(os.fstat(f.fileno())): return False
            if staged:
                os.replace(staged, name, src_dir_fd=root, dst_dir_fd=root)
                staged = None
            else:
                os.unlink(name, dir_fd=root)
        return True
    finally:
        if staged:
            try: os.unlink(staged, dir_fd=root)
            except FileNotFoundError: pass
try:
    print("ok" if apply() else "changed")
except OSError as error:
    if error.errno not in (errno.EEXIST, errno.ENOENT, errno.ENOTDIR, errno.ELOOP): raise
    print("changed")
finally:
    if tmp:
        try: os.unlink(tmp)
        except FileNotFoundError: pass
`;

export async function reconcileWarmFile(
  sandbox: SandboxInstance, mount: string, rel: string, previousHash?: string, data?: Buffer,
): Promise<boolean> {
  const temp = data ? "/tmp/ovo-patch-" + crypto.randomUUID() : null;
  if (temp && data) await sandbox.writeFile(temp, data);
  const args = Buffer.from(JSON.stringify([mount, rel, previousHash ?? null, temp, data ? sha256Hex(data) : null])).toString("base64");
  const command = `/usr/bin/python3 -IS -c '${applyPatch.replaceAll("'", "'\\''")}' ${args}`;
  const result = await sandbox.exec(command, { workingDirectory: "/", timeoutSeconds: 60 });
  if (result.exitCode !== 0) {
    if (temp) await sandbox.exec(`rm -f -- ${temp}`, { workingDirectory: "/" });
    throw new Error(`Warm file refresh failed (exit ${result.exitCode})`);
  }
  return result.stdout.trim() === "ok";
}
