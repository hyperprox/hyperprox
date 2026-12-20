// Real progress inside an install step, from fixture apt output (test/fixtures/apt): a percentage only from package
// counts, sub-stage lines, a cleaned tail, and no percentage at all for output that cannot be counted.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ProgressTracker, Redactor, TAIL_LINES, COUNT_CAP, MAX_PARTIAL, type StepProgress } from "../src/lib/install-progress"

const fixture = (n: string) => readFileSync(join(__dirname, "fixtures", "apt", n), "utf8")
const APT = fixture("install-web-stack.txt")

/** Feed line by line, recording the view after each. */
function views(text: string, t = new ProgressTracker()): StepProgress[] {
  const out: StepProgress[] = []
  for (const l of text.split("\n")) { t.feed(l + "\n"); out.push(t.view()) }
  return out
}
const at = (vs: StepProgress[], text: string, needle: string) => vs[text.split("\n").findIndex(l => l.includes(needle))]

test("before apt says what it will do, there is no percentage: a list refresh is unmeasured", () => {
  const vs = views(APT)
  const refresh = at(vs, APT, "Fetched 90.5 kB")
  assert.equal(refresh.kind, "working")
  assert.equal(refresh.percent, undefined)
  assert.equal(refresh.stage, "Refreshing package lists")
})

test("downloads count real packages: 'Downloading 2/6 packages', and the percent is actions done over actions owed", () => {
  const vs = views(APT)
  const sum = at(vs, APT, "newly installed")
  assert.deepEqual([sum.kind, sum.percent, sum.done, sum.total, sum.stage], ["packages", 0, 0, 18, "Downloading 0/6 packages"])
  const two = at(vs, APT, "Get:2 http://10.20.0.5/debian trixie/main")
  assert.equal(two.stage, "Downloading 2/6 packages")
  assert.equal(two.done, 2)
  assert.equal(two.percent, Math.floor(2 / 18 * 100))
})

test("unpack and set-up lines name the package and move the count; it reaches 100 only when every package is set up", () => {
  const vs = views(APT)
  const unpack = at(vs, APT, "Unpacking php8.4-common")
  assert.equal(unpack.stage, "Unpacking php8.4-common")
  assert.equal(unpack.done, 6 + 4) // all six downloaded (dpkg has started), four unpacked
  const fpm = at(vs, APT, "Setting up php8.4-cli")
  assert.equal(fpm.stage, "Setting up php8.4-cli")
  assert.equal(fpm.done, 17)
  assert.equal(fpm.percent, Math.floor(17 / 18 * 100))
  // Every percent shown came from a count, never went backwards, and never showed 100 while work was owed.
  const pcts = vs.filter(v => v.kind === "packages").map(v => v.percent!)
  assert.ok(pcts.every((p, i) => i === 0 || p >= pcts[i - 1]))
  assert.ok(pcts.every(p => p < 100))
})

test("once every package is set up the run is over; what follows (wp-cli, curl) has no percentage", () => {
  const t = new ProgressTracker()
  t.feed(APT)
  const end = t.view()
  assert.equal(end.kind, "working")
  assert.equal(end.percent, undefined)
  t.feed(fixture("after-apt.txt"))
  const after = t.view()
  assert.equal(after.kind, "working")
  assert.equal(after.percent, undefined)
  assert.equal(after.stage, "100  512k  100  512k")
  assert.ok(after.tail.includes("Success: WordPress downloaded."), "terminal colour codes are stripped")
  assert.ok(!after.tail.some(l => l.includes("\x1b") || l.includes("\r")))
})

test("chunks split anywhere give the same result as whole lines", () => {
  const whole = new ProgressTracker(); whole.feed(APT.slice(0, APT.indexOf("Setting up php8.4-cli")))
  const bits = new ProgressTracker()
  const part = APT.slice(0, APT.indexOf("Setting up php8.4-cli"))
  for (let i = 0; i < part.length; i += 7) bits.feed(part.slice(i, i + 7))
  assert.deepEqual(bits.view(), whole.view())
})

test("the tail keeps only the last few lines", () => {
  const t = new ProgressTracker(); t.feed(APT)
  const v = t.view()
  assert.equal(v.tail.length, TAIL_LINES)
  assert.equal(v.tail.at(-1), "Processing triggers for php8.4-fpm (8.4.11-1) ...")
})

test("apt's Status-Fd lines are counted too, and are not shown in the tail", () => {
  const vs = views(fixture("status-fd.txt"))
  const dl = vs[2]
  assert.equal(dl.stage, "Downloading 2/2 packages")
  const last = vs[6]
  assert.deepEqual([last.kind, last.done, last.total, last.stage], ["packages", 5, 6, "Setting up mariadb-common"])
  assert.ok(!last.tail.some(l => l.startsWith("pmstatus:") || l.startsWith("dlstatus:")))
})

test("a second apt run starts its own count", () => {
  const t = new ProgressTracker(); t.feed(APT)
  t.feed("1 upgraded, 1 newly installed, 0 to remove and 3 not upgraded.\nGet:1 http://10.20.0.5/debian trixie/main amd64 curl amd64 8.14.1-2 [269 kB]\n")
  const v = t.view()
  assert.deepEqual([v.kind, v.total, v.done, v.stage], ["packages", 6, 1, "Downloading 1/2 packages"])
})

test("nothing to install is not a run", () => {
  const t = new ProgressTracker(); t.feed("0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n")
  assert.equal(t.view().kind, "working")
})

// ── Review fixes: bounded counts, bounded unfinished line, secrets redacted ──

test("hostile counts cannot hang it: huge summary and dlstatus numbers are capped, and answer at once", () => {
  const t = new ProgressTracker()
  const t0 = Date.now()
  t.feed("0 upgraded, 999999999 newly installed, 999999999 to remove and 0 not upgraded.\n")
  t.feed("dlstatus:1:0:Retrieving file 999999999 of 999999999\n")
  for (let i = 0; i < 50_000; i++) t.feed("Get:1 http://10.20.0.5/debian trixie/main amd64 junk amd64 1 [1 kB]\n")
  const v = t.view()
  assert.ok(Date.now() - t0 < 5000)
  assert.equal(v.total, COUNT_CAP * 3 + COUNT_CAP)
  assert.ok(v.done! <= COUNT_CAP)
})

test("an endless line with no line break is cut, not kept whole", () => {
  const t = new ProgressTracker()
  for (let i = 0; i < 200; i++) t.feed("x".repeat(10_000))
  assert.ok((t as any).partial.length <= MAX_PARTIAL)
  t.feed("\n")
  assert.ok(t.view().tail.at(-1)!.length <= 240)
})

test("a secret is *** even when the output splits it across chunks, and nothing is lost", () => {
  const pw = "Zq9-hunter2-Kx7"
  const out = `start\nDB_PASSWORD=${pw}\nadmin ${pw} ok\nend\n`
  for (const size of [1, 3, 7, 1000]) {
    const r = new Redactor([pw, "short", "10.20.0.41x"])
    let kept = ""
    for (let i = 0; i < out.length; i += size) kept += r.push(out.slice(i, i + size))
    kept += r.flush()
    assert.ok(!kept.includes(pw), `chunk ${size}`)
    assert.equal(kept, out.split(pw).join("***"))
  }
  const none = new Redactor(["abc"]) // under six characters: not treated as a secret
  assert.equal(none.push("abc def"), "abc def")
})
