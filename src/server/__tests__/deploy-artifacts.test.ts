import assert from 'node:assert/strict'
import { describe, test } from 'bun:test'
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const DEPLOY_DIR = path.join(REPO_ROOT, 'deploy/server')
const INSTALL_PATH = path.join(DEPLOY_DIR, 'install.sh')

function readDeployFile(name: string): string {
  return fs.readFileSync(path.join(DEPLOY_DIR, name), 'utf8')
}

type InstallFixture = {
  root: string
  home: string
  env: NodeJS.ProcessEnv
  cleanup: () => void
}

function makeInstallFixture(options: {
  os?: string
  failHealth?: boolean
  failRestart?: boolean
} = {}): InstallFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccode-install-test-'))
  const home = path.join(root, 'home')
  const binDir = path.join(root, 'fake-bin')
  const bunDir = path.join(home, '.bun/bin')
  const log = path.join(root, 'commands.log')
  for (const dir of [home, binDir, bunDir]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(log, '')
  const writeCommand = (dir: string, name: string, body: string) => {
    const commandPath = path.join(dir, name)
    fs.writeFileSync(commandPath, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  }
  const record = 'printf \'%s\\n\' "$(basename "$0") $*" >> "$FAKE_LOG"'
  writeCommand(binDir, 'id', '[ "${1:-}" = "-u" ] && { printf \'1000\\n\'; exit 0; }\nexit 1')
  writeCommand(binDir, 'whoami', 'printf \'fixture-user\\n\'')
  writeCommand(binDir, 'uname', `case "\${1:-}" in -s) printf '${options.os ?? 'Linux'}\\n' ;; -m) printf 'x86_64\\n' ;; esac`)
  writeCommand(binDir, 'git', `${record}
if [ "\${1:-}" = "-C" ]; then exit 0; fi
for arg do install_dir="$arg"; done
mkdir -p "$install_dir/.git" "$install_dir/adapters" "$install_dir/bin" "$install_dir/desktop"
printf '{}\n' > "$install_dir/package.json"
printf '{}\n' > "$install_dir/desktop/package.json"
printf '#!/bin/sh\n' > "$install_dir/bin/claude-haha"`)
  writeCommand(bunDir, 'bun', `${record}
if [ "\${1:-}" = "-e" ]; then printf '0.9.3-test\\n'; fi`)
  writeCommand(binDir, 'curl', `${record}
[ "\${FAKE_HEALTH_FAIL:-0}" = "1" ] && exit 22
printf '{"status":"ok"}\\n'`)
  writeCommand(binDir, 'systemctl', `${record}
if [ "\${FAKE_FAIL_RESTART:-0}" = "1" ] && [ "\${1:-}" = "--user" ] && [ "\${2:-}" = "restart" ]; then exit 1; fi
exit 0`)
  writeCommand(binDir, 'launchctl', record)
  writeCommand(binDir, 'ufw', `${record}\nprintf 'Status: inactive\\n'`)
  for (const name of ['sleep', 'apt-get', 'dnf', 'yum', 'rg', 'unzip', 'ssh', 'ss', 'loginctl']) {
    writeCommand(binDir, name, record)
  }
  writeCommand(binDir, 'sudo', 'exit 1')

  return {
    root,
    home,
    env: {
      HOME: home,
      PATH: `${binDir}:/usr/local/bin:/usr/bin:/bin`,
      TMPDIR: root,
      FAKE_LOG: log,
      FAKE_HEALTH_FAIL: options.failHealth ? '1' : '0',
      FAKE_FAIL_RESTART: options.failRestart ? '1' : '0',
      CC_HAHA_INSTALL_DIR: path.join(root, 'app'),
      CC_HAHA_WORKSPACE_ROOT: path.join(root, 'projects'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

function runInstall(fixture: InstallFixture, args?: string[]): SpawnSyncReturns<string> {
  const result = spawnSync('bash', [
    INSTALL_PATH,
    ...(args ?? ['--no-browser', '--public-url', 'https://code.example.com']),
  ], {
    env: fixture.env,
    encoding: 'utf8',
    timeout: 20_000,
  })
  assert.equal(result.error, undefined)
  return result
}

describe('deploy/server artifacts regression guards', () => {
  test('Dockerfile uses three Ubuntu stages and installs Node and Bun from local archives', () => {
    const dockerfile = readDeployFile('Dockerfile')
    const runtimeStart = dockerfile.indexOf('FROM base AS runtime')
    assert.ok(runtimeStart > 0)
    const runtimeSection = dockerfile.slice(runtimeStart)
    assert.equal(dockerfile.match(/^FROM /gm)?.length, 3)
    assert.match(dockerfile, /FROM \$\{BASE_IMAGE\} AS base/)
    for (const required of [
      'ARG NODE_ARCHIVE=node-v22.14.0-linux-x64.tar.xz',
      'ARG BUN_ARCHIVE=bun-linux-x64-baseline-1.4.3.tgz',
      'COPY deploy/server/tools/${NODE_ARCHIVE} /tmp/node.tar.xz',
      'COPY deploy/server/tools/${BUN_ARCHIVE} /tmp/bun.tgz',
      'tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1',
      'tar -xzf /tmp/bun.tgz -C /tmp',
      '/etc/apt/sources.list.d/ubuntu.sources',
      'FROM base AS deps\nARG INSTALL_H5\nARG CN_MIRROR\nARG NPM_REGISTRY',
    ]) {
      assert.ok(dockerfile.includes(required), required)
    }
    assert.equal(dockerfile.includes('apt-cfg.sh'), false)
    assert.equal(dockerfile.includes('node.sh'), false)
    assert.equal(dockerfile.includes('aria2'), false)
    assert.doesNotMatch(dockerfile, /NODE_MIRROR|BUN_MIRROR|DOWNLOAD_KIND/)
    assert.doesNotMatch(dockerfile, /oven\/bun|deb\.debian\.org|security\.debian\.org/)

    for (const required of [
      '/app/package.json',
      '/app/bun.lock',
      '/app/bunfig.toml',
      '/app/preload.ts',
      '/app/tsconfig.json',
      '/app/node_modules',
      '/app/bin',
      '/app/src',
      '/app/stubs',
      '/app/adapters',
      '/app/desktop/dist',
      '/usr/local/bin/claude-haha',
      '/usr/local/bin/claude-server',
      'USER root',
      'CLAUDE_CONFIG_DIR=/root/.claude',
      'CC_HAHA_WORKSPACE_ROOTS=/works:/home',
      'EXPOSE 6060',
      'ENTRYPOINT ["/usr/local/bin/claude-entrypoint.sh"]',
      "curl --noproxy '*' -fsS http://127.0.0.1:6060/health",
    ]) {
      assert.ok(`${runtimeSection}\n${readDeployFile('entrypoint.sh')}`.includes(required), required)
    }
    assert.equal(/sh \/opt\/cbuild\/apt-cfg\.sh/g.test(runtimeSection), false)
    assert.equal(dockerfile.includes('# syntax=docker/dockerfile:1'), false)
    assert.match(runtimeSection, /CMD \["bun".*"--port", "6060"\]/)
  })

  test('docker-compose.yml uses the simplified root runtime and sidecar defaults', () => {
    const compose = readDeployFile('docker-compose.yml')
    for (const required of [
      'NODE_ARCHIVE: ${NODE_ARCHIVE:-node-v22.14.0-linux-x64.tar.xz}',
      'BUN_ARCHIVE: ${BUN_ARCHIVE:-bun-linux-x64-baseline-1.4.3.tgz}',
      'CN_MIRROR: ${CN_MIRROR:-1}',
      'APT_MIRROR: ${APT_MIRROR:-http://repo.huaweicloud.com}',
      'NPM_REGISTRY: ${NPM_REGISTRY:-https://registry.npmmirror.com}',
      'container_name: ccode',
      'container_name: ccode-browser',
      'container_name: ccode-tunnel',
      'user: "0:0"',
      'HOME: "/root"',
      'CLAUDE_CONFIG_DIR: "/root/.claude"',
      'CC_HAHA_WORKSPACE_ROOTS: "${CC_HAHA_WORKSPACE_ROOTS:-/works:/home}"',
      'IS_SANDBOX: "1"',
      '${CC_HAHA_CONFIG_DIR:-./config}:/root/.claude',
      '${CC_HAHA_WORKSPACE_DIR:-./works}:/works',
      'http://ccode-browser:9222',
      'http://ccode:6060',
    ]) {
      assert.ok(compose.includes(required), required)
    }
    assert.equal(compose.includes('BUN_IMAGE:'), false)
    assert.equal(compose.includes('HOME: "/home/root"'), false)
    assert.equal(compose.includes('cc_haha_config:/home/cchaha/.claude'), false)
  })

  test('CUDA builder uses local archives and configures the APT mirror before installation', () => {
    const builder = readDeployFile('ccode.dc').split('\nFROM nvidia/cuda:')[0]
    const mirror = builder.indexOf('MIRROR="${MIRROR%/}"; \\')
    assert.notEqual(mirror, -1)
    assert.ok(mirror < builder.indexOf('    apt-get update; \\'))
    assert.ok(builder.includes('s|http://archive.ubuntu.com|${MIRROR}|g;'))
    assert.ok(builder.includes('s|http://security.ubuntu.com|${MIRROR}|g;'))
    for (const required of [
      'ARG NODE_ARCHIVE=node-v22.14.0-linux-x64.tar.xz',
      'ARG BUN_ARCHIVE=bun-linux-x64-baseline-1.4.3.tgz',
      'COPY ./tools/${NODE_ARCHIVE} /tmp/node.tar.xz',
      'COPY ./tools/${BUN_ARCHIVE} /tmp/bun.tgz',
      'tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1',
      'tar -xzf /tmp/bun.tgz -C /tmp',
    ]) {
      assert.ok(builder.includes(required), required)
    }
    assert.equal(builder.includes('node.sh'), false)
    assert.equal(builder.includes('aria2'), false)
  })

  test('Bun installs freeze lockfiles, limit concurrency and log resolution details', () => {
    const cuda = readDeployFile('ccode.dc')
    assert.ok(cuda.includes('ARG NPM_REGISTRY=https://repo.huaweicloud.com/repository/npm'))
    assert.equal(cuda.match(/\sinstall-deps(?=\)|$)/gm)?.length, 4)
    for (const [file, installCount] of [['Dockerfile', 6], ['ccode.dc', 1]] as const) {
      const commands = readDeployFile(file).match(/bun install[^\n]*/g) ?? []
      assert.equal(commands.length, installCount, `${file} must check every Bun install`)
      for (const command of commands) {
        for (const option of ['--frozen-lockfile', '--network-concurrency=32', '--verbose']) {
          assert.ok(command.includes(option), `${file}: ${command} must include ${option}`)
        }
      }
    }
  })

  test('CUDA desktop supports NoMachine without running the installer at startup', () => {
    const image = readDeployFile('ccode.dc')
    const script = path.join(DEPLOY_DIR, 'gdesk0.sh')
    execFileSync('bash', ['-n', script])
    assert.match(image, /nomachine\) \/usr\/local\/bin\/gdesk0\.sh install/)
    assert.ok(image.includes('/usr/local/bin/gdesk0.sh health'))
    const invalid = spawnSync('bash', [script, 'start'], {
      env: { PATH: '/usr/bin:/bin', GDESK_RESOLUTION: 'invalid' }, encoding: 'utf8',
    })
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /invalid GDESK_RESOLUTION|run as root/)
  })

  test('NVIDIA image pins the host driver version and installs from an offline archive', () => {
    const image = readDeployFile('ccode.dc')
    assert.ok(image.includes('ARG NVIDIA_DRIVER_VERSION=580.95.05'))
    assert.ok(image.includes('GDESK_NVIDIA_DRIVER_VERSION=${NVIDIA_DRIVER_VERSION}'))
    assert.ok(image.indexOf('ARG NVIDIA_DRIVER_VERSION=580.95.05') < image.indexOf('nomachine) /usr/local/bin/gdesk0.sh install'))
    assert.match(image, /RUN --mount=type=bind,source=tools,target=\/root\/app\/tools/)
  })

  test('NVIDIA offline driver installation rejects missing, invalid and incomplete archives', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccode-nvidia-install-test-'))
    try {
      const binDir = path.join(root, 'fake-bin')
      const toolsDir = path.join(root, 'tools')
      const moduleDir = path.join(root, 'xorg')
      const log = path.join(root, 'calls.log')
      fs.mkdirSync(binDir)
      fs.mkdirSync(toolsDir)
      fs.writeFileSync(log, '')
      for (const [name, body] of Object.entries({
        id: 'printf \'0\n\'',
        dpkg: '[ "${1:-}" = "--print-architecture" ] && printf \'%s\\n\' "$FAKE_ARCH"',
        modprobe: 'exit 0',
        ldconfig: 'printf \'ldconfig %s\\n\' "$*" >> "$FAKE_LOG"',
      })) {
        fs.writeFileSync(path.join(binDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
      }
      fs.writeFileSync(path.join(binDir, 'sh'), `#!/bin/sh
printf 'sh %s\\n' "$*" >> "$FAKE_LOG"
if [ "\${2:-}" = "--check" ]; then exit "\${FAKE_VALID_DRIVER:-1}"; fi
[ "\${FAKE_SKIP_FILES:-0}" = "1" ] && exit 0
for arg do
  case "$arg" in --x-module-path=*) module_dir="\${arg#*=}" ;; esac
done
mkdir -p "$module_dir/drivers" "$module_dir/extensions"
: > "$module_dir/drivers/nvidia_drv.so"
: > "$module_dir/extensions/libglxserver_nvidia.so.$NVIDIA_DRIVER_VERSION"
ln -sf "libglxserver_nvidia.so.$NVIDIA_DRIVER_VERSION" "$module_dir/extensions/libglxserver_nvidia.so"
`, { mode: 0o755 })
      const source = readDeployFile('gdesk0.sh')
      const script = path.join(root, 'install-driver.sh')
      fs.writeFileSync(script, source.slice(0, source.indexOf('install_desktop() {')))
      const run = (options: { arch?: string; check?: number; moduleDir?: string; omitFiles?: boolean; path?: string } = {}) => spawnSync('/bin/bash', [script], {
        env: {
          PATH: options.path ?? `${binDir}:/usr/bin:/bin`,
          TOOLS_DIR: toolsDir,
          NVIDIA_XORG_DIR: options.moduleDir ?? moduleDir,
          NVIDIA_DRIVER_VERSION: '580.95.05',
          FAKE_ARCH: options.arch ?? 'amd64',
          FAKE_VALID_DRIVER: String(options.check ?? 0),
          FAKE_SKIP_FILES: options.omitFiles ? '1' : '0',
          FAKE_LOG: log,
        },
        encoding: 'utf8',
      })
      fs.appendFileSync(script, '\ninstall_nvidia_driver\n')

      const missing = run()
      assert.notEqual(missing.status, 0)
      assert.match(missing.stderr, /missing .*NVIDIA-Linux-x86_64-580\.95\.05\.run/)
      assert.match(missing.stderr, /deploy\/server\/tools/)
      const unsupported = run({ arch: 'arm64' })
      assert.notEqual(unsupported.status, 0)
      assert.match(unsupported.stderr, /amd64.*arm64/)
      const archive = path.join(toolsDir, 'NVIDIA-Linux-x86_64-580.95.05.run')
      if (!fs.existsSync(archive)) fs.writeFileSync(archive, 'fixture archive')
      const corrupt = run({ check: 1 })
      assert.notEqual(corrupt.status, 0)
      assert.match(corrupt.stderr, /integrity check failed/)
      fs.renameSync(path.join(binDir, 'modprobe'), path.join(root, 'modprobe'))
      const missingModprobe = run({ path: binDir })
      assert.notEqual(missingModprobe.status, 0)
      assert.match(missingModprobe.stderr, /modprobe.*kmod/)
      fs.renameSync(path.join(root, 'modprobe'), path.join(binDir, 'modprobe'))
      const installed = run()
      assert.equal(installed.status, 0, installed.stderr)
      const commands = fs.readFileSync(log, 'utf8')
      for (const flag of [
        '--check', '--silent', '--no-kernel-modules', '--no-x-check', '--no-systemd',
        '--no-install-compat32-libs', '--glvnd-egl-config-path=/usr/share/glvnd/egl_vendor.d',
        `--x-module-path=${moduleDir}`,
      ]) {
        assert.ok(commands.includes(flag), `missing installer option ${flag}`)
      }
      const incomplete = run({ moduleDir: path.join(root, 'not-created'), omitFiles: true })
      assert.notEqual(incomplete.status, 0)
      assert.match(incomplete.stderr, /nvidia_drv\.so.*libglxserver_nvidia\.so/)
      assert.equal(fs.readFileSync(log, 'utf8').includes('https://'), false)
      const desktopInstall = source.slice(source.indexOf('install_desktop() {'), source.indexOf('healthy() {'))
      assert.match(desktopInstall, /\bkmod\b/)
      assert.ok(desktopInstall.indexOf('kmod') < desktopInstall.indexOf('install_nvidia_driver'))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('NVIDIA startup rejects a host driver that differs from the image userspace', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccode-nvidia-version-test-'))
    try {
      const binDir = path.join(root, 'bin')
      fs.mkdirSync(binDir)
      fs.writeFileSync(path.join(binDir, 'nvidia-smi'), '#!/bin/sh\nprintf \'%s\\n\' "$FAKE_DRIVER_VERSION"\n', { mode: 0o755 })
      const script = path.join(DEPLOY_DIR, 'gdesk0.sh')
      const run = (hostVersion: string, imageVersion: string) => spawnSync('bash', ['-c', `
        source "$1" --help >/dev/null
        require_nvidia_driver_version
      `, 'test', script], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          GDESK_NVIDIA_DRIVER_VERSION: imageVersion,
          FAKE_DRIVER_VERSION: hostVersion,
        },
        encoding: 'utf8',
      })
      assert.equal(run('580.95.05', '580.95.05').status, 0)
      const mismatch = run('570.86.10', '580.95.05')
      assert.notEqual(mismatch.status, 0)
      assert.match(mismatch.stderr, /NVIDIA driver version mismatch/)
      assert.match(mismatch.stderr, /570\.86\.10.*580\.95\.05/)
      assert.match(mismatch.stderr, /rebuild.*NVIDIA_DRIVER_VERSION/)
      const scriptText = readDeployFile('gdesk0.sh')
      assert.ok(scriptText.slice(scriptText.indexOf('start_nvidia() {')).includes('require_nvidia_driver_version'))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('headless Xorg selects the requested PCI device and only auto falls back', () => {
    const script = path.join(DEPLOY_DIR, 'gdesk0.sh')
    const run = (backend: string, command: string) => spawnSync('bash', ['-c', `
      source "$1" --help >/dev/null
      timeout() { [[ "$3" == -i && "$4" == 2 ]] && printf '00000001:AF:0A.0\\n'; }
      start_nvidia() { return 1; }
      runuser() { echo simulated-xvfb "$@"; }
      wait_display() { wait "$xpid"; }
      ${command}
    `, 'test', script], { encoding: 'utf8', env: {
      PATH: '/usr/bin:/bin', GDESK_DISPLAY_BACKEND: backend, GDESK_GPU_INDEX: '2', GDESK_RESOLUTION: '2560x1440',
    } })
    const config = run('nvidia', 'nvidia_config')
    assert.equal(config.status, 0, config.stderr)
    assert.match(config.stdout, /BusID "PCI:175@1:10:0"/)
    assert.match(config.stdout, /Virtual 2560 1440/)
    assert.doesNotMatch(config.stdout, /UseDisplayDevice/)
    assert.match(config.stdout, /AllowEmptyInitialConfiguration/)
    const glx = 'direct rendering: Yes\nOpenGL vendor string: NVIDIA Corporation\nOpenGL renderer string: '
    assert.equal(run('nvidia', `is_nvidia_renderer '${glx}llvmpipe'`).status, 1)
    assert.equal(run('nvidia', `is_nvidia_renderer '${glx}NVIDIA RTX'`).status, 0)
    const strict = run('nvidia', 'start_display')
    assert.equal(strict.status, 1)
    assert.doesNotMatch(strict.stdout, /simulated-xvfb/)
    for (const mode of ['auto', 'xvfb']) {
      const fallback = run(mode, 'start_display')
      assert.equal(fallback.status, 0, fallback.stderr)
      assert.match(fallback.stdout, /simulated-xvfb/)
      assert.match(fallback.stdout, /LIBGL_ALWAYS_SOFTWARE=1/)
      assert.match(fallback.stdout, /__EGL_VENDOR_LIBRARY_FILENAMES=\S+50_mesa\.json/)
      assert.match(fallback.stdout, /Xvfb .* -extension GLX/)
    }
  })

  test('desktop startup uses system D-Bus instead of Conda executables', () => {
    const script = readDeployFile('gdesk0.sh')
    assert.match(script, /^\s+\/usr\/bin\/dbus-uuidgen --ensure$/m)
    assert.match(script, /^\s+\/usr\/bin\/dbus-daemon --system --nofork --nopidfile &$/m)
    assert.match(script, /^\s+\/usr\/bin\/dbus-run-session -- startxfce4 &$/m)
  })

  test('container workspace roots include /home and support multiple directories', () => {
    assert.match(readDeployFile('ccode.dc'), /CC_HAHA_WORKSPACE_ROOTS=\/home\s/)
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccode-roots-'))
    try {
      const roots = ['works', 'home', 'extra projects'].map(name => path.join(root, name))
      const configured = `${roots[0]}:${roots[1]},${roots[2]}`
      const output = execFileSync('bash', [path.join(DEPLOY_DIR, 'entrypoint.sh'), 'printenv', 'CC_HAHA_WORKSPACE_ROOTS'], {
        env: { HOME: root, CC_HAHA_SERVER_MODE: 'local', CC_HAHA_WORKSPACE_ROOTS: configured },
        encoding: 'utf8',
      })
      assert.equal(output.trim(), configured)
      assert.deepEqual(fs.readdirSync(root).sort(), ['.claude', 'extra projects', 'home', 'works'])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('entrypoint creates only configured directories without printing credentials', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccode-entrypoint-test-'))
    try {
      const binDir = path.join(root, 'fake-bin')
      fs.mkdirSync(binDir)
      fs.writeFileSync(path.join(binDir, 'claude-haha'), '#!/bin/sh\nprintf \'fake command: %s\\n\' "$*"\nprintf \'cch_srv_fixture-token\\n\'\n', { mode: 0o755 })
      const configDir = path.join(root, 'config/custom')
      const workspace = path.join(root, 'projects/work')
      const output = execFileSync('bash', [path.join(DEPLOY_DIR, 'entrypoint.sh'), 'printf', 'server started'], {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          HOME: path.join(root, 'home'),
          CLAUDE_CONFIG_DIR: configDir,
          CC_HAHA_WORKSPACE_ROOTS: workspace,
          CC_HAHA_SERVER_MODE: 'remote',
        },
        encoding: 'utf8',
      })
      assert.equal(output, 'server started')
      assert.ok(fs.statSync(configDir).isDirectory())
      assert.ok(fs.statSync(workspace).isDirectory())
      assert.equal(fs.existsSync(path.join(root, 'home/.claude')), false)
      assert.deepEqual(fs.readdirSync(root).sort(), ['config', 'fake-bin', 'projects'])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('user installation writes the real unit and shims and registers a service', () => {
    const fixture = makeInstallFixture()
    try {
      const legacyDir = path.join(fixture.home, '.local/share/cc-haha-server')
      fs.mkdirSync(legacyDir, { recursive: true })
      fs.writeFileSync(path.join(legacyDir, 'keep.txt'), 'legacy user files')
      const result = runInstall(fixture)
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      const unit = fs.readFileSync(path.join(fixture.home, '.config/systemd/user/ccode-server.service'), 'utf8')
      assert.ok(unit.includes('ExecStart='))
      assert.ok(unit.includes('--port 6060 --workspace-root ' + fixture.env.CC_HAHA_WORKSPACE_ROOT))
      assert.ok(unit.includes(`Environment=HOME=${fixture.home}`))
      assert.ok(unit.includes(`Environment=CLAUDE_CONFIG_DIR=${path.join(fixture.home, '.claude')}`))
      assert.ok(unit.includes('--public-url https://code.example.com'))
      assert.equal(unit.includes('User='), false)
      const binDir = path.join(fixture.home, '.local/bin')
      assert.ok(fs.statSync(path.join(binDir, 'claude-haha')).mode & 0o111)
      assert.ok(fs.statSync(path.join(binDir, 'ccode-server')).mode & 0o111)
      const systemctl = fs.readFileSync(fixture.env.FAKE_LOG as string, 'utf8')
      assert.ok(systemctl.includes('systemctl --user daemon-reload'))
      assert.ok(systemctl.includes('systemctl --user enable ccode-server.service'))
      assert.ok(systemctl.includes('systemctl --user restart ccode-server.service'))
      assert.ok(systemctl.includes('server pair --url http://127.0.0.1:6060 --public-url https://code.example.com'), systemctl)
      assert.ok(fs.readFileSync(path.join(legacyDir, 'keep.txt'), 'utf8') === 'legacy user files')
      assert.ok(result.stdout.includes(`--install-dir ${legacyDir}`), result.stdout)
    } finally {
      fixture.cleanup()
    }
  })

  test('systemd system units keep identity and working directory on separate lines', () => {
    const script = readDeployFile('install.sh')
    const functionStart = script.indexOf('write_systemd_unit() {')
    const functionEnd = script.indexOf('\n}\n\nregister_system_systemd_service', functionStart)
    assert.ok(functionStart >= 0 && functionEnd > functionStart)
    const unit = execFileSync('bash', ['-c', `${script.slice(functionStart, functionEnd + 2)}\nwrite_systemd_unit system`], {
      env: {
        TARGET_USER: 'fixture-user',
        TARGET_HOME: '/tmp/ccode-fixture/home',
        INSTALL_DIR: '/tmp/ccode-fixture/app',
        APP_VERSION: '0.9.3-test',
        BUN_BIN: '/tmp/ccode-fixture/bun',
        HOST: '127.0.0.1',
        PORT: '6060',
        WORKSPACE_ROOT: '/tmp/ccode-fixture/projects',
        PUBLIC_URL: '',
        START_EXTRA_ARGS: '',
      },
      encoding: 'utf8',
    })
    assert.match(unit, /^User=fixture-user$/m)
    assert.match(unit, /^Group=fixture-user$/m)
    assert.match(unit, /^WorkingDirectory=\/tmp\/ccode-fixture\/app$/m)
  })

  test('fails when the user service restart fails', () => {
    const fixture = makeInstallFixture({ failRestart: true })
    try {
      const result = runInstall(fixture)
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
      assert.ok(result.stderr.includes('Failed to register the server service'))
    } finally {
      fixture.cleanup()
    }
  })

  test('fails instead of waiting when the health endpoint never succeeds', () => {
    const fixture = makeInstallFixture({ failHealth: true })
    try {
      const result = runInstall(fixture)
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)
      assert.ok(result.stderr.includes('/health did not respond within 15s'))
      assert.ok(result.stderr.includes('journalctl --user -u ccode-server.service'))
      const log = fs.readFileSync(fixture.env.FAKE_LOG as string, 'utf8')
      assert.equal(log.match(/^curl .*\/health$/gm)?.length, 30)
      assert.equal(log.match(/^sleep /gm)?.length, 30)
    } finally {
      fixture.cleanup()
    }
  })

  test('uninstall removes services and selected app files but preserves user data', () => {
    const fixture = makeInstallFixture()
    try {
      const unitDir = path.join(fixture.home, '.config/systemd/user')
      const binDir = path.join(fixture.home, '.local/bin')
      fs.mkdirSync(unitDir, { recursive: true })
      fs.mkdirSync(binDir, { recursive: true })
      for (const name of ['cc-haha-server.service', 'ccode-server.service']) {
        fs.writeFileSync(path.join(unitDir, name), '[Service]\n')
      }
      for (const name of ['cc-haha-server', 'ccode-server', 'claude-haha']) {
        fs.writeFileSync(path.join(binDir, name), 'shim')
      }
      fs.mkdirSync(fixture.env.CC_HAHA_INSTALL_DIR as string)
      fs.writeFileSync(path.join(fixture.env.CC_HAHA_INSTALL_DIR as string, 'old-version.txt'), 'old version')
      const configFile = path.join(fixture.home, '.claude/settings.json')
      const workspace = fixture.env.CC_HAHA_WORKSPACE_ROOT as string
      fs.mkdirSync(path.dirname(configFile), { recursive: true })
      fs.mkdirSync(workspace, { recursive: true })
      fs.writeFileSync(configFile, '{"fixture":true}')
      fs.writeFileSync(path.join(workspace, 'keep.txt'), 'keep workspace')
      const result = runInstall(fixture, ['--uninstall'])
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      assert.equal(fs.existsSync(path.join(unitDir, 'cc-haha-server.service')), false)
      assert.equal(fs.existsSync(path.join(unitDir, 'ccode-server.service')), false)
      for (const name of ['cc-haha-server', 'ccode-server', 'claude-haha']) {
        assert.equal(fs.existsSync(path.join(binDir, name)), false)
      }
      assert.equal(fs.existsSync(fixture.env.CC_HAHA_INSTALL_DIR as string), false)
      assert.equal(fs.readFileSync(configFile, 'utf8'), '{"fixture":true}')
      assert.equal(fs.readFileSync(path.join(workspace, 'keep.txt'), 'utf8'), 'keep workspace')
    } finally {
      fixture.cleanup()
    }
  })

  test('launchd installation forwards the port, workspace, and isolated home', () => {
    const fixture = makeInstallFixture({ os: 'Darwin' })
    try {
      const result = runInstall(fixture)
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      const plist = fs.readFileSync(path.join(fixture.home, 'Library/LaunchAgents/dev.cchaha.server.plist'), 'utf8')
      for (const required of [
        '<string>6060</string>',
        '<string>--workspace-root</string>',
        `<string>${fixture.env.CC_HAHA_WORKSPACE_ROOT}</string>`,
        '<key>HOME</key>',
        `<string>${fixture.home}</string>`,
        '<key>CLAUDE_CONFIG_DIR</key>',
        `<string>${path.join(fixture.home, '.claude')}</string>`,
        '<string>https://code.example.com</string>',
      ]) {
        assert.ok(plist.includes(required), required)
      }
      const log = fs.readFileSync(fixture.env.FAKE_LOG as string, 'utf8')
      assert.ok(log.includes('launchctl load -w '))
    } finally {
      fixture.cleanup()
    }
  })

  test('node.sh downloads fixed Node and Bun archives to tools without arguments or installation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccode-download-test-'))
    try {
      const scriptDir = path.join(root, 'scripts')
      const binDir = path.join(root, 'fake-bin')
      const log = path.join(root, 'calls.log')
      fs.mkdirSync(scriptDir, { recursive: true })
      fs.mkdirSync(binDir)
      fs.copyFileSync(path.join(DEPLOY_DIR, 'scripts/node.sh'), path.join(scriptDir, 'node.sh'))
      fs.writeFileSync(log, '')
      fs.writeFileSync(path.join(binDir, 'uname'), '#!/bin/sh\nprintf \'%s\\n\' "$FAKE_ARCH"\n', { mode: 0o755 })
      fs.writeFileSync(path.join(binDir, 'curl'), `#!/bin/sh
printf 'curl %s\\n' "$*" >> "$FAKE_LOG"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then
    : > "$2"
    shift 2
  else
    shift
  fi
done
`, { mode: 0o755 })
      fs.writeFileSync(path.join(binDir, 'tar'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })

      for (const [machineArch, nodeArch, bunPackage] of [
        ['x86_64', 'x64', 'bun-linux-x64-baseline'],
        ['aarch64', 'arm64', 'bun-linux-aarch64'],
      ]) {
        const result = spawnSync('sh', [path.join(scriptDir, 'node.sh')], {
          cwd: root,
          env: {
            PATH: `${binDir}:/usr/bin:/bin`,
            TMPDIR: root,
            FAKE_ARCH: machineArch,
            FAKE_LOG: log,
            NODE_VERSION: 'invalid',
            NODE_MIRROR: 'invalid',
            BUN_VERSION: 'invalid',
            BUN_MIRROR: 'invalid',
            DOWNLOAD_KIND: 'invalid',
          },
          encoding: 'utf8',
        })
        assert.equal(result.status, 0, result.stderr)
        const nodeArchive = `node-v22.14.0-linux-${nodeArch}.tar.xz`
        const bunArchive = `${bunPackage}-1.4.3.tgz`
        assert.ok(fs.statSync(path.join(root, 'tools', nodeArchive)).isFile())
        assert.ok(fs.statSync(path.join(root, 'tools', bunArchive)).isFile())
        const calls = fs.readFileSync(log, 'utf8')
        assert.ok(calls.includes(`--output ${path.join(root, 'tools', `.${nodeArchive}.tmp`)} https://npmmirror.com/mirrors/node/v22.14.0/${nodeArchive}`))
        assert.ok(calls.includes(`--output ${path.join(root, 'tools', `.${bunArchive}.tmp`)} https://cdn.npmmirror.com/packages/%40oven/${bunPackage}/1.4.3/${bunArchive}`))
      }
      assert.equal(fs.readFileSync(log, 'utf8').match(/^curl /gm)?.length, 4)
      assert.deepEqual(fs.readdirSync(root).sort(), ['calls.log', 'fake-bin', 'scripts', 'tools'])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('shell artifacts parse and installer retains noninteractive and path-safe behavior', () => {
    execFileSync('bash', ['-n', INSTALL_PATH])
    execFileSync('bash', ['-n', path.join(DEPLOY_DIR, 'entrypoint.sh')])
    assert.doesNotMatch(readDeployFile('install.sh'), /chown -R .*WORKSPACE_ROOT/)
    assert.ok(readDeployFile('entrypoint.sh').includes('export CC_HAHA_SERVER_AUTO_BOOTSTRAP=0'))
    const desktop = readDeployFile('ccode.dc')
    assert.ok(desktop.includes('ENTRYPOINT ["/usr/local/bin/claude-entrypoint.sh", "/usr/local/bin/ccode-desktop-entrypoint.sh"]'))
    assert.ok(desktop.includes('http://127.0.0.1:${CC_HAHA_PORT:-6060}/health'))
    const scriptDir = path.join(DEPLOY_DIR, 'scripts')
    for (const name of fs.readdirSync(scriptDir).filter(name => name.endsWith('.sh'))) {
      execFileSync('sh', ['-n', path.join(scriptDir, name)])
    }
    const script = readDeployFile('install.sh')
    for (const required of [
      'DEBIAN_FRONTEND=noninteractive',
      'UCF_FORCE_CONFOLD=1',
      '--force-confold',
      '--single-branch --no-tags',
      '--workspace-root',
      'test -x "\\$PWD"',
      'unset CALLER_DIR',
      'curl --noproxy \'*\' -fsS "http://127.0.0.1:${PORT}/health"',
      'journalctl -u ccode-server.service -n 50 --no-pager',
    ]) {
      assert.ok(script.includes(required), required)
    }
    assert.equal(script.includes('rmdir "$INSTALL_DIR"'), false)
    assert.doesNotMatch(script, /\blibasound2\b|\blibatk-bridge2\.0-0\b/)
    assert.equal(script.includes('CC_HAHA_WORKSPACE_ROOT'), true)
    assert.equal(script.includes('--works-root'), false)
  })
})
