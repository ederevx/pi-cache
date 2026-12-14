#!/usr/bin/env python3
"""pi-cache test entry: the pinned kit, one pool, every step.

Run from the repository root:

    python3 tests/run.py

The kit is verified against its pin before anything is planned; its manifest
names every Node suite, and the lint, installer-guard and installer
round-trip steps run beside them. Every step's jobs share one pool, so a run
never starts more test processes than this host has processors, and
PI_TEST_JOBS lowers that ceiling.

Exit codes: 0 every step and every case passed; 1 a step, a case or a
cleanup failed; 2 a required input or interpreter was refused before any
job ran.
"""

import os
import shutil
import sys
import tempfile
from dataclasses import dataclass, replace

TESTS = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(TESTS)
sys.path.insert(0, TESTS)

from kit import verify  # noqa: E402
from kit import configuration  # noqa: E402
from kit import manifest  # noqa: E402
from kit import pool as scheduler  # noqa: E402
from kit import process as supervisor  # noqa: E402
from kit import result  # noqa: E402
from kit import typescript  # noqa: E402

MANIFEST = "manifest.txt"
HARNESS = "harness.ts"


class MissingInterpreter(Exception):
    """A required interpreter could not be resolved while planning."""


@dataclass(frozen=True)
class Verdict:
    """What one step's outcomes say: its status and the cases it lost."""

    ok: bool
    elapsed: float = 0.0
    failed: tuple = ()
    notes: tuple = ()
    measured: object = None


class Step:
    """One named step, the jobs that decide it, and their verdict."""

    def __init__(self, name, jobs):
        self.name = name
        self.jobs = tuple(jobs)

    def report(self, outcomes):
        """Judge this step's own outcomes, printing what they said."""
        raise NotImplementedError

    def _show(self, outcome):
        """A failed job's output, and whatever the pool said about it."""
        text = ""
        if outcome.log_path:
            try:
                with open(outcome.log_path, encoding="utf-8",
                          errors="replace") as handle:
                    text = handle.read()
            except OSError:
                text = ""
        if text:
            sys.stdout.write(text if text.endswith("\n") else text + "\n")
        if outcome.error:
            print("     " + outcome.error)


class CommandStep(Step):
    """A program whose exit status is its verdict, shown when it fails."""

    def report(self, outcomes):
        outcome = outcomes[0]
        ok = not outcome.failed
        if not ok:
            self._show(outcome)
        return Verdict(ok=ok, elapsed=outcome.elapsed_seconds)


class SuiteStep(Step):
    """The Node suite: one kit worker job per manifest file, combined."""

    def __init__(self, name, suite, names):
        super().__init__(name, suite.jobs(names))

    def report(self, outcomes):
        """Every file's document, in manifest order, and the cases it lost."""
        measured = []
        failed = []
        notes = []
        elapsed = 0.0
        for outcome in outcomes:
            elapsed += outcome.elapsed_seconds
            try:
                document = result.read_result(outcome)
            except ValueError as error:
                # A file that left no usable document measured nothing: its
                # own log is the evidence, and it fails as itself.
                notes.append("%s: %s" % (outcome.job.name, error))
                self._show(outcome)
                continue
            measured.append(document)
            failed.extend("%s: %s" % (outcome.job.name, name)
                          for name in document.failed)
        total = result.combine(measured)
        ok = not total.failed and not notes and not any(
            outcome.failed for outcome in outcomes)
        return Verdict(ok=ok, elapsed=elapsed, failed=tuple(failed),
                       notes=tuple(notes), measured=total)


class TestEntry:
    """One invocation: verify, plan, run one pool, report, and clean up."""

    def __init__(self, root):
        self.root = root
        self.tests = os.path.join(root, "tests")
        self.kit = os.path.join(self.tests, "kit")
        self.scratch_parent = os.path.join(os.path.expanduser("~"), ".tmp")

    def run(self):
        """This invocation's exit status."""
        try:
            verify.verify(self.kit)
            settings = configuration.Configuration.from_environment()
            steps = self.plan(settings)
        except (verify.KitDamaged, manifest.ManifestError,
                MissingInterpreter) as error:
            print("refused: %s" % (error,), file=sys.stderr)
            return 2
        return self.execute(steps, settings)

    def plan(self, settings):
        """Every step, in the order the run reports it."""
        names = [name for name in self.declared()
                 if name.endswith(typescript.SUFFIX)]
        bash = shutil.which("bash")
        if bash is None:
            raise MissingInterpreter("no bash interpreter found")
        suite = typescript.TypeScriptSuite(
            self.root, os.path.join(self.tests, HARNESS), settings.timeout)
        return (
            self.command("tests/oop_lint.py", settings,
                         (sys.executable, "tests/oop_lint.py")),
            self.command("tests/link_guard.py", settings,
                         (sys.executable, "tests/link_guard.py")),
            SuiteStep("TypeScript suite", suite, names),
            self.command("tests/install_guard_test.py", settings,
                         (sys.executable, "tests/install_guard_test.py")),
            self.command("tests/scripts_test.sh", settings,
                         (os.path.abspath(bash), "tests/scripts_test.sh")),
        )

    def declared(self):
        """The Node files the manifest declares, in the order it gives them."""
        return manifest.load(os.path.join(self.tests, MANIFEST), self.tests,
                             ".ts")

    def command(self, name, settings, command):
        """One command step, as the job that runs it under this run's scratch."""
        job = result.Job(index=0, name=name, command=tuple(command),
                         cwd=self.root, timeout_seconds=settings.timeout)
        return CommandStep(name, (job,))

    def execute(self, steps, settings):
        """Run one queue of every step's jobs, report it, and clean up."""
        os.makedirs(self.scratch_parent, exist_ok=True)
        scratch = tempfile.mkdtemp(prefix="pi-cache-run-",
                                   dir=self.scratch_parent)
        process = supervisor.Process(scratch, settings)
        pool = scheduler.TestPool(process=process, settings=settings)
        outcomes = ()
        ok = False
        try:
            jobs, slices = self.queue(steps)
            outcomes = pool.run(jobs)
            ok = self.report(steps, slices, outcomes)
        finally:
            problems = self.release(process, outcomes)
            if not problems:
                try:
                    shutil.rmtree(scratch)
                except OSError as error:
                    problems.append("%s: %s" % (scratch, error))
        for problem in problems:
            print("FAIL cleanup: " + problem, file=sys.stderr)
        if problems:
            print("scratch left at " + scratch, file=sys.stderr)
            return 1
        print("every step passed on this host" if ok else "suite failed")
        return 0 if ok else 1

    def queue(self, steps):
        """Every step's jobs as one dense queue, and each step's slice."""
        jobs = []
        slices = []
        for step in steps:
            start = len(jobs)
            for job in step.jobs:
                jobs.append(replace(job, index=len(jobs)))
            slices.append((start, len(jobs)))
        return tuple(jobs), tuple(slices)

    def report(self, steps, slices, outcomes):
        """Print every step's status in plan order and the run's totals."""
        verdicts = []
        for step, (start, end) in zip(steps, slices):
            verdict = step.report(outcomes[start:end])
            verdicts.append(verdict)
            print("%s %s (%.1fs)" % ("ok  " if verdict.ok else "FAIL",
                                     step.name, verdict.elapsed))
            for note in verdict.notes:
                print("     problem: " + note)
        suite = result.combine([verdict.measured for verdict in verdicts
                                if verdict.measured is not None])
        print("typescript: %d ran, %d passed, %d failed, %d skipped"
              % (suite.ran, suite.passed, len(suite.failed),
                 len(suite.skipped)))
        passed = len([verdict for verdict in verdicts if verdict.ok])
        print("steps: %d/%d passed" % (passed, len(verdicts)))
        for step, verdict in zip(steps, verdicts):
            if not verdict.ok:
                print("FAIL " + step.name, file=sys.stderr)
        for verdict in verdicts:
            for name in verdict.failed:
                print("FAIL " + name, file=sys.stderr)
            for note in verdict.notes:
                print("FAIL " + note, file=sys.stderr)
        return all(verdict.ok for verdict in verdicts)

    def release(self, process, outcomes):
        """Every job's tree back to the pool; an unclean one is named."""
        problems = []
        for outcome in outcomes:
            try:
                process.cleanup(outcome)
            except (OSError, ValueError) as error:
                problems.append("%s: %s" % (outcome.job.name, error))
        return problems


if __name__ == "__main__":
    sys.exit(TestEntry(REPO).run())
