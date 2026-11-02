/**
 * `sandboxDoctor` — the preflight that backs a future `gfh doctor`.
 *
 * The operator's requirement is that a change must be proven to help and proven not to break
 * anything. Neither claim survives a sandbox that is quietly broken: if `--network none` were not
 * actually blocking egress, or the rootfs were not actually read-only, the isolation would be a
 * comment rather than a control. So the doctor does not read configuration and report intent — it
 * **runs containers and observes what happens**, including two probes that must FAIL:
 *
 *   - an egress attempt under `--network none`, which must not succeed
 *   - a write to the read-only rootfs, which must not succeed
 *
 * A probe that unexpectedly succeeds is reported as a failure of the sandbox, not as a pass.
 *
 * Everything here is cheap: the round trips use `alpine:3.20` (12 MB) and take well under a
 * second each once it is cached. Image *sizes* are reported so the operator can see what a first
 * run will cost in disk and download before it happens.
 */

import { basename } from "node:path";
import {
  assertNoBannedArgs,
  docker,
  dockerAvailability,
  ensureImage,
  GFH_LABEL,
  GFH_LABEL_VALUE,
  imageDiskSize,
  imageSizeBytes,
  removeContainer,
  type DockerAvailability,
} from "./docker.js";
import { IMAGES, UTILITY_IMAGE } from "./toolchain.js";
import type { Toolchain } from "./types.js";

/**
 * One image's local availability.
 *
 * Two sizes because docker reports two: `sizeBytes` is `docker image inspect .Size` (content
 * size — under Docker Desktop's containerd store this is the compressed figure) and `onDisk` is
 * the string `docker images` prints, which is the number an operator can actually reconcile.
 */
export interface ImageStatus {
  toolchain: Toolchain | "utility";
  ref: string;
  present: boolean;
  sizeBytes: number | null;
  onDisk: string | null;
  approxSizeMb: number;
  note: string;
}

/** A probe that ran a real container. `expected` records whether success or failure is correct. */
export interface Probe {
  name: string;
  /** True when the probe observed what it is supposed to observe. */
  ok: boolean;
  durationMs: number;
  detail: string;
}

export interface DoctorReport {
  /** True only when docker is usable AND every isolation probe behaved correctly. */
  ok: boolean;
  docker: DockerAvailability;
  /** Plain-language note about what isolation this actually buys on this platform. */
  isolationNote: string;
  images: ImageStatus[];
  probes: Probe[];
  /** Leftover labelled containers/volumes from an interrupted run. */
  orphans: { containers: number; volumes: number };
  /** Actionable next steps. Empty when `ok`. Printed verbatim by the CLI. */
  remedies: string[];
  warnings: string[];
}

export interface DoctorOptions {
  /** Pull any missing toolchain image. Default false — the doctor reports, it does not download. */
  pull?: boolean;
  /** Skip the container round trips (docker reachability only). Default false. */
  quick?: boolean;
  signal?: AbortSignal;
}

const PROBE_LIMITS = [
  "--memory", "256m",
  "--memory-swap", "256m",
  "--pids-limit", "64",
  "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges",
  "--user", "65534:65534",
  "--read-only",
  "--tmpfs", "/tmp:rw,size=8m,mode=1777",
];

/**
 * Check that the sandbox is usable, end to end, and say exactly what to fix if it is not.
 *
 * Never throws for an unhealthy environment — an unhealthy environment is the thing it is
 * reporting on. It only rejects if the promise machinery breaks.
 */
export async function sandboxDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const warnings: string[] = [];
  const remedies: string[] = [];
  const probes: Probe[] = [];

  const dockerInfo = await dockerAvailability();

  const isolationNote =
    dockerInfo.operatingSystem?.includes("Docker Desktop") && process.platform === "win32"
      ? "Docker Desktop on Windows runs every container inside a WSL2 lightweight VM, so a container escape " +
        "lands in that VM rather than on the Windows user account. That is the isolation this stage relies on."
      : "Containers share the host kernel. This defends against careless or opportunistic code in a " +
        "third-party repo, not against a determined attacker with a kernel escape.";

  if (!dockerInfo.present) {
    remedies.push("Install Docker Desktop, then reopen your shell so `docker` is on PATH.");
  } else if (!dockerInfo.daemonReachable) {
    remedies.push("Start Docker Desktop and wait until `docker info` succeeds.");
  } else if (dockerInfo.osType && dockerInfo.osType !== "linux") {
    remedies.push('Docker is in Windows-container mode. Tray icon → "Switch to Linux containers".');
  }

  const images: ImageStatus[] = [];
  if (dockerInfo.daemonReachable) {
    const entries: Array<{ toolchain: Toolchain | "utility"; ref: string; approxSizeMb: number; note: string }> = [
      { toolchain: "utility", ref: UTILITY_IMAGE, approxSizeMb: 12, note: "volume seeding and doctor probes; never runs third-party commands" },
      ...(["node", "go", "python"] as const).map((t) => ({
        toolchain: t as Toolchain,
        ref: IMAGES[t].ref,
        approxSizeMb: IMAGES[t].approxSizeMb,
        note: IMAGES[t].why,
      })),
    ];
    for (const e of entries) {
      let size = await imageSizeBytes(e.ref);
      if (size === null && opts.pull) {
        const res = await ensureImage(e.ref, { ...(opts.signal ? { signal: opts.signal } : {}) });
        size = res.sizeBytes;
        if (res.error) warnings.push(res.error);
      }
      images.push({
        toolchain: e.toolchain,
        ref: e.ref,
        present: size !== null,
        sizeBytes: size,
        onDisk: size !== null ? await imageDiskSize(e.ref) : null,
        approxSizeMb: e.approxSizeMb,
        note: e.note,
      });
    }
    const missing = images.filter((i) => !i.present);
    if (missing.length > 0 && !opts.pull) {
      remedies.push(
        `Pull the base images once (about ${missing.reduce((a, b) => a + b.approxSizeMb, 0)} MB total): ` +
          missing.map((m) => `docker pull ${m.ref}`).join(" ; "),
      );
    }
  }

  const utilityPresent = images.some((i) => i.ref === UTILITY_IMAGE && i.present);
  if (dockerInfo.daemonReachable && !opts.quick && utilityPresent) {
    probes.push(await helloWorldProbe(opts.signal));
    probes.push(await egressBlockedProbe(opts.signal));
    probes.push(await readOnlyRootfsProbe(opts.signal));
    probes.push(await nonRootProbe(opts.signal));
  } else if (dockerInfo.daemonReachable && !opts.quick && !utilityPresent) {
    warnings.push(`isolation probes skipped: ${UTILITY_IMAGE} is not pulled yet (run the doctor with pull enabled)`);
  }

  const orphans = dockerInfo.daemonReachable ? await countOrphans() : { containers: 0, volumes: 0 };
  if (orphans.containers > 0 || orphans.volumes > 0) {
    warnings.push(
      `${orphans.containers} container(s) and ${orphans.volumes} volume(s) from interrupted sandbox runs are still present`,
    );
    remedies.push("Reap them with reapOrphans() (a future `gfh prune --sandbox`), or: docker ps -aq --filter label=gfh.sandbox=1 | xargs docker rm -f");
  }

  for (const p of probes) {
    if (!p.ok) remedies.push(`Sandbox isolation probe "${p.name}" did not behave correctly: ${p.detail}`);
  }

  const ok =
    dockerInfo.present &&
    dockerInfo.daemonReachable &&
    (dockerInfo.osType ?? "linux") === "linux" &&
    probes.every((p) => p.ok) &&
    (opts.quick || probes.length > 0);

  return { ok, docker: dockerInfo, isolationNote, images, probes, orphans, remedies, warnings };
}

async function probeRun(name: string, args: string[], timeoutMs = 60_000, signal?: AbortSignal): Promise<{ code: number; out: string; ms: number }> {
  const containerName = `gfh-sbx-doctor-${basename(name).replace(/[^a-z0-9]/gi, "-")}-${Date.now().toString(36)}`;
  const full = [
    "run",
    "--name", containerName,
    "--label", `${GFH_LABEL}=${GFH_LABEL_VALUE}`,
    ...PROBE_LIMITS,
    ...args,
  ];
  assertNoBannedArgs(full);
  const started = Date.now();
  const res = await docker(full, { timeoutMs, ...(signal ? { signal } : {}) });
  await removeContainer(containerName);
  return { code: res.code, out: (res.stdout + res.stderr).trim().slice(0, 400), ms: Date.now() - started };
}

/** A container starts, runs a command and returns its output. The baseline liveness check. */
async function helloWorldProbe(signal?: AbortSignal): Promise<Probe> {
  const token = `gfh-${Date.now().toString(36)}`;
  const r = await probeRun("hello-world", ["--network", "none", "--entrypoint", "/bin/sh", UTILITY_IMAGE, "-c", `echo ${token}`], 60_000, signal);
  return {
    name: "hello-world round trip",
    ok: r.code === 0 && r.out.includes(token),
    durationMs: r.ms,
    detail: r.code === 0 && r.out.includes(token) ? "container started, ran a command and returned its stdout" : `exit ${r.code}: ${r.out}`,
  };
}

/**
 * `--network none` must genuinely block egress.
 *
 * Deliberately inverted: this probe PASSES when the request FAILS. It targets a raw IP as well as
 * a hostname so that a "success" cannot be explained away as DNS being unavailable — with no
 * network interface at all, both must fail.
 */
async function egressBlockedProbe(signal?: AbortSignal): Promise<Probe> {
  const script = "wget -q -T 3 -O - http://1.1.1.1/ 2>&1 || wget -q -T 3 -O - http://example.com/ 2>&1 || echo BLOCKED";
  const r = await probeRun("egress-blocked", ["--network", "none", "--entrypoint", "/bin/sh", UTILITY_IMAGE, "-c", script], 60_000, signal);
  const blocked = r.out.includes("BLOCKED");
  return {
    name: "--network none blocks egress",
    ok: blocked,
    durationMs: r.ms,
    detail: blocked
      ? "outbound HTTP to a raw IP and to a hostname both failed, as required"
      : `a container with --network none reached the network — isolation is NOT working: ${r.out}`,
  };
}

/** The rootfs must be read-only. Inverted like the egress probe: the write must fail. */
async function readOnlyRootfsProbe(signal?: AbortSignal): Promise<Probe> {
  const script = "touch /etc/gfh-probe 2>/dev/null && echo WROTE || echo REFUSED";
  const r = await probeRun("read-only-rootfs", ["--network", "none", "--entrypoint", "/bin/sh", UTILITY_IMAGE, "-c", script], 60_000, signal);
  const refused = r.out.includes("REFUSED");
  return {
    name: "--read-only rootfs refuses writes",
    ok: refused,
    durationMs: r.ms,
    detail: refused ? "writing to /etc was refused (read-only filesystem)" : `the container wrote to its rootfs: ${r.out}`,
  };
}

/** Commands must not run as uid 0. */
async function nonRootProbe(signal?: AbortSignal): Promise<Probe> {
  const r = await probeRun("non-root", ["--network", "none", "--entrypoint", "/bin/sh", UTILITY_IMAGE, "-c", "id -u"], 60_000, signal);
  const uid = Number.parseInt(r.out.split("\n")[0] ?? "", 10);
  return {
    name: "commands run as a non-root user",
    ok: Number.isFinite(uid) && uid !== 0,
    durationMs: r.ms,
    detail: Number.isFinite(uid) ? `uid inside the container is ${uid}` : `could not read the uid: ${r.out}`,
  };
}

async function countOrphans(): Promise<{ containers: number; volumes: number }> {
  const filter = `label=${GFH_LABEL}=${GFH_LABEL_VALUE}`;
  const ps = await docker(["ps", "--all", "--quiet", "--filter", filter], { timeoutMs: 30_000 });
  const vols = await docker(["volume", "ls", "--quiet", "--filter", filter], { timeoutMs: 30_000 });
  const count = (s: string): number => s.split("\n").map((l) => l.trim()).filter(Boolean).length;
  return { containers: ps.code === 0 ? count(ps.stdout) : 0, volumes: vols.code === 0 ? count(vols.stdout) : 0 };
}

/** Render a `DoctorReport` for a terminal. */
export function formatDoctorReport(r: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`sandbox: ${r.ok ? "OK" : "NOT USABLE"}`);
  lines.push(
    `  docker: ${r.docker.present ? (r.docker.cliVersion ?? "present") : "NOT FOUND"}` +
      (r.docker.daemonReachable
        ? ` · daemon ${r.docker.serverVersion} · ${r.docker.operatingSystem} · ${r.docker.storageDriver} · ${r.docker.osType}`
        : ` · DAEMON UNREACHABLE${r.docker.error ? ` (${r.docker.error})` : ""}`),
  );
  lines.push(`  isolation: ${r.isolationNote}`);
  if (r.images.length > 0) {
    lines.push("  images:");
    for (const i of r.images) {
      const size = i.present
        ? `${i.onDisk ?? "?"} on disk (${i.sizeBytes != null ? `${(i.sizeBytes / 1024 / 1024).toFixed(0)} MB` : "?"} content)`
        : `not pulled (~${i.approxSizeMb} MB)`;
      lines.push(`    ${i.present ? "✓" : "·"} ${i.ref.padEnd(22)} ${size}`);
    }
  }
  if (r.probes.length > 0) {
    lines.push("  probes:");
    for (const p of r.probes) lines.push(`    ${p.ok ? "✓" : "✗"} ${p.name} (${p.durationMs} ms) — ${p.detail}`);
  }
  for (const w of r.warnings) lines.push(`  ⚠ ${w}`);
  for (const m of r.remedies) lines.push(`  → ${m}`);
  return lines.join("\n");
}
