import "./setup";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { USER_TZ, todayPromptLine, userDayBounds, zonedWallTimeToUtc } from "../src/services/userTime";

const iso = (value: string) => zonedWallTimeToUtc(value).toISOString();

describe("user timezone", () => {
  it("defaults to US Central", () => {
    assert.equal(USER_TZ, process.env.JOBS_TIMEZONE ?? "America/Chicago");
  });

  it("formats today's local date and weekday", () => {
    // 03:00Z is still the previous evening in Central.
    assert.equal(
      todayPromptLine(new Date("2026-12-12T03:00:00Z")),
      `Today is Friday, 2026-12-11 (${USER_TZ}).`
    );
  });
});

describe("zonedWallTimeToUtc", { skip: USER_TZ !== "America/Chicago" }, () => {
  it("reads date-only values as local midnight in CST and CDT", () => {
    assert.equal(iso("2026-12-08"), "2026-12-08T06:00:00.000Z");
    assert.equal(iso("2026-07-01"), "2026-07-01T05:00:00.000Z");
  });

  it("reads offset-less datetimes as local wall time", () => {
    assert.equal(iso("2026-12-08T09:00"), "2026-12-08T15:00:00.000Z");
    assert.equal(iso("2026-07-01T09:30:15.250"), "2026-07-01T14:30:15.250Z");
    assert.equal(iso("2026-12-08 09:00"), "2026-12-08T15:00:00.000Z");
  });

  it("parses explicit offsets and Z as-is", () => {
    assert.equal(iso("2026-12-08T09:00:00Z"), "2026-12-08T09:00:00.000Z");
    assert.equal(iso("2026-12-08T09:00:00-05:00"), "2026-12-08T14:00:00.000Z");
    assert.equal(iso("2026-12-08T09:00:00+01:00"), "2026-12-08T08:00:00.000Z");
  });

  it("is DST-correct across the spring-forward transition (2026-03-08)", () => {
    assert.equal(iso("2026-03-08T01:30"), "2026-03-08T07:30:00.000Z"); // CST
    assert.equal(iso("2026-03-08T03:30"), "2026-03-08T08:30:00.000Z"); // CDT
    assert.equal(iso("2026-03-08T02:30"), "2026-03-08T08:30:00.000Z"); // skipped hour -> after the gap
  });

  it("is DST-correct across the fall-back transition (2026-11-01)", () => {
    assert.equal(iso("2026-11-01T00:30"), "2026-11-01T05:30:00.000Z"); // CDT
    assert.equal(iso("2026-11-01T01:30"), "2026-11-01T06:30:00.000Z"); // repeated hour -> first (CDT)
    assert.equal(iso("2026-11-01T02:30"), "2026-11-01T08:30:00.000Z"); // CST
  });

  it("rejects impossible or malformed values", () => {
    for (const bad of ["2026-02-30", "2026-13-01", "2026-12-08T25:00", "tomorrow", "2026-12", ""]) {
      assert.throws(() => zonedWallTimeToUtc(bad), /Invalid date/, bad);
    }
  });
});

describe("userDayBounds", { skip: USER_TZ !== "America/Chicago" }, () => {
  const bounds = (date: string) => {
    const { start, end } = userDayBounds(date);
    return [start.toISOString(), end.toISOString()];
  };

  it("covers a normal CST day and CDT day", () => {
    assert.deepEqual(bounds("2026-12-08"), ["2026-12-08T06:00:00.000Z", "2026-12-09T05:59:59.999Z"]);
    assert.deepEqual(bounds("2026-07-01"), ["2026-07-01T05:00:00.000Z", "2026-07-02T04:59:59.999Z"]);
  });

  it("spans 23 hours on spring-forward and 25 on fall-back", () => {
    const hours = (date: string) => {
      const { start, end } = userDayBounds(date);
      return (end.valueOf() + 1 - start.valueOf()) / 3_600_000;
    };
    assert.equal(hours("2026-03-08"), 23);
    assert.equal(hours("2026-11-01"), 25);
    assert.equal(hours("2026-12-08"), 24);
  });

  it("rolls the next day over month and year ends", () => {
    assert.deepEqual(bounds("2026-12-31"), ["2026-12-31T06:00:00.000Z", "2027-01-01T05:59:59.999Z"]);
  });

  it("only accepts a date", () => {
    assert.throws(() => userDayBounds("2026-12-08T09:00"), /Invalid date/);
  });
});
