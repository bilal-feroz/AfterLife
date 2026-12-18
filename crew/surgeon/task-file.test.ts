import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  brokenInvariants,
  failingPointsOf,
  matrixCommandFor,
  renderTaskFile,
  writeTaskFile,
  type SurgeonJob,
} from "./task-file.ts";

const fixtures = join(import.meta.dirname, "fixtures");

function legacyJob(): SurgeonJob {
  return JSON.parse(readFileSync(join(fixtures, "legacy-job.json"), "utf8")) as SurgeonJob;
}

function contentFor(job: SurgeonJob) {
  const failingPoints = failingPointsOf(job);
  return { job, failingPoints, invariants: brokenInvariants(failingPoints) };
}

describe("task file", () => {
  function snapshot(name: string): string {
    return readFileSync(join(fixtures, name), "utf8").replaceAll("\r\n", "\n");
  }

  it("matches the snapshot", () => {
    assert.equal(renderTaskFile(contentFor(legacyJob())), snapshot("task-file.snapshot.md"));
    assert.equal(
      renderTaskFile({ ...contentFor(legacyJob()), canRunCommands: true }),
      snapshot("task-file.snapshot.md"),
    );
  });

  it("matches the no-shell snapshot, which leaves the checks to the Gatekeeper", () => {
    const markdown = renderTaskFile({ ...contentFor(legacyJob()), canRunCommands: false });
    assert.equal(markdown, snapshot("task-file.no-shell.snapshot.md"));
    assert.doesNotMatch(markdown, /npm ci/);
    assert.doesNotMatch(markdown, /^Run `npm test`/m);
    assert.match(markdown, /the Gatekeeper runs both on this branch/);
  });

  it("renders the same bytes whatever order the rows and files come in", () => {
    const job = legacyJob();
    const shuffled: SurgeonJob = {
      ...job,
      rows: [...job.rows].reverse().map((row) => ({ ...row, invariants: [...row.invariants].reverse() })),
      files: [...job.files, ...job.files],
    };
    assert.equal(renderTaskFile(contentFor(shuffled)), renderTaskFile(contentFor(job)));
  });

  it("keeps only this job's red rows and names the invariants they break", () => {
    const failing = failingPointsOf(legacyJob());
    assert.deepEqual(
      failing.map((row) => row.point),
      ["after-shipment", "after-charge-before-ack"],
    );
    assert.deepEqual(brokenInvariants(failing), ["charge-at-most-once", "no-lost-orders"]);
  });

  it("handles empty input, unknown invariants and table-breaking text", () => {
    const job: SurgeonJob = {
      id: "odd",
      files: ["a.ts"],
      matrixCommand: "node chaos/matrix-cli.ts --only odd",
      rows: [
        { job: "odd", point: "somewhere-new", invariants: [], ok: false },
        { job: "odd", point: "after-email", invariants: [{ name: "x", ok: false, detail: "a | b\nc" }], ok: false },
      ],
    };
    const markdown = renderTaskFile({ job, failingPoints: job.rows, invariants: ["mystery"] });
    assert.match(markdown, /\| `after-email` \| `x` \| a \\\| b c \|/);
    assert.match(markdown, /\| `somewhere-new` \| \(none named\) \| the cell is red \|/);
    assert.ok(markdown.indexOf("after-email") < markdown.indexOf("somewhere-new"));
    assert.match(markdown, /^- `mystery`$/m);
    assert.match(markdown, /node chaos\/matrix-cli\.ts --only odd/);
    const empty = renderTaskFile({ job: { ...job, rows: [] }, failingPoints: [], invariants: [] });
    assert.match(empty, /No red rows were handed over\./);
    assert.match(empty, /- \(none named\)/);
    assert.equal(matrixCommandFor({ id: "legacy", files: [], rows: [] }), "node chaos/matrix-cli.ts --job legacy");
  });

  it("writes the file and returns its Markdown", () => {
    const dir = mkdtempSync(join(tmpdir(), "afterlife-task-file-"));
    try {
      const specPath = join(dir, "nested", "task.md");
      const written = writeTaskFile({ ...contentFor(legacyJob()), specPath });
      assert.equal(written.path, specPath);
      assert.equal(readFileSync(specPath, "utf8"), written.markdown);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
