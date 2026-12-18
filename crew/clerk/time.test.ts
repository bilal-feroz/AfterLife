import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AFTERLIFE_TZ_ENV,
  afterlifeTimeZone,
  DEFAULT_TIME_ZONE,
  TIME_ZONE_ENV,
  clockTime,
  isoInstant,
  localTimeNumbers,
  requireTimeZone,
  timeZoneFrom,
  zoneName,
} from "./time.ts";

describe("the report's time zone", () => {
  it("is MORNING_REPORT_TZ, else UTC", () => {
    assert.equal(TIME_ZONE_ENV, "MORNING_REPORT_TZ");
    assert.equal(DEFAULT_TIME_ZONE, "UTC");
    assert.equal(timeZoneFrom({}), "UTC");
    assert.equal(timeZoneFrom({ MORNING_REPORT_TZ: "  " }), "UTC");
    assert.equal(timeZoneFrom({ MORNING_REPORT_TZ: " Asia/Kolkata " }), "Asia/Kolkata");
  });

  it("falls back to AFTERLIFE_TZ, the crew's one zone, which the night-shift log uses too", () => {
    assert.equal(AFTERLIFE_TZ_ENV, "AFTERLIFE_TZ");
    assert.equal(afterlifeTimeZone({}), "UTC");
    assert.equal(afterlifeTimeZone({ AFTERLIFE_TZ: " Europe/London " }), "Europe/London");
    assert.equal(timeZoneFrom({ AFTERLIFE_TZ: "Asia/Kolkata" }), "Asia/Kolkata");
    assert.equal(timeZoneFrom({ AFTERLIFE_TZ: "Asia/Kolkata", MORNING_REPORT_TZ: "America/New_York" }), "America/New_York");
    assert.equal(timeZoneFrom({ AFTERLIFE_TZ: "Asia/Kolkata", MORNING_REPORT_TZ: " " }), "Asia/Kolkata");
    assert.throws(() => afterlifeTimeZone({ AFTERLIFE_TZ: "Mars/Olympus_Mons" }), /AFTERLIFE_TZ must be an IANA time zone/);
    assert.throws(() => timeZoneFrom({ AFTERLIFE_TZ: "Mars/Olympus_Mons" }), /AFTERLIFE_TZ must be an IANA time zone/);
  });

  it("refuses a name that is not an IANA time zone", () => {
    assert.equal(requireTimeZone("America/New_York"), "America/New_York");
    for (const name of ["Mars/Olympus_Mons", "IST plus a bit", "+05:30x"]) {
      assert.throws(() => requireTimeZone(name), /MORNING_REPORT_TZ must be an IANA time zone such as Asia\/Kolkata/, name);
    }
    assert.throws(() => timeZoneFrom({ MORNING_REPORT_TZ: "Nowhere/Special" }), RangeError);
  });
});

describe("clockTime", () => {
  it("shows an ISO time as hours and minutes in UTC by default", () => {
    assert.equal(clockTime("2026-12-18T00:05:09.123Z"), "00:05 UTC");
    assert.equal(clockTime("2026-12-18T23:55Z"), "23:55 UTC");
    assert.equal(clockTime("2026-12-18T00:05:00+01:00"), "23:05 UTC");
  });

  it("shows it in another zone with the zone's short name", () => {
    assert.equal(clockTime("2026-12-17T21:00:00.000Z", "Asia/Kolkata"), "02:30 IST");
    assert.equal(clockTime("2026-12-18T00:05:00.000Z", "Asia/Kolkata"), "05:35 IST");
    assert.equal(clockTime("2026-12-18T00:05:00.000Z", "America/New_York"), "19:05 EST");
  });

  it("shows any other text as it is", () => {
    assert.equal(clockTime("at dawn", "Asia/Kolkata"), "at dawn");
    assert.equal(clockTime("2026-13-45T99:99:00.000Z"), "2026-13-45T99:99:00.000Z");
  });
});

describe("zoneName", () => {
  const winter = new Date("2026-12-18T00:00:00.000Z");

  it("finds the abbreviation in the locale where the zone is used", () => {
    assert.equal(zoneName(winter, "UTC"), "UTC");
    assert.equal(zoneName(winter, "Asia/Kolkata"), "IST");
    assert.equal(zoneName(winter, "America/New_York"), "EST");
  });

  it("falls back to the GMT offset for a zone no English locale abbreviates", () => {
    assert.match(zoneName(winter, "Asia/Kathmandu"), /^(?:[A-Za-z]{2,6}|GMT[+\-\u2212]5:45)$/);
  });
});

describe("isoInstant and localTimeNumbers", () => {
  it("reads only ISO times", () => {
    assert.equal(isoInstant("2026-12-18T00:05:00.000Z")?.toISOString(), "2026-12-18T00:05:00.000Z");
    assert.equal(isoInstant("2026-12-18"), undefined);
    assert.equal(isoInstant("t"), undefined);
    assert.equal(isoInstant("2026-13-01T00:00:00.000Z"), undefined);
  });

  it("gives every number a time shows in the zone, and none for other text", () => {
    const numbers = localTimeNumbers("2026-12-17T21:00:00.000Z", "Asia/Kolkata").map(Number);
    for (const value of [2026, 12, 18, 2, 30]) {
      assert.ok(numbers.includes(value), `${value} in ${numbers.join(", ")}`);
    }
    assert.ok(localTimeNumbers("2026-12-17T21:00:00.000Z", "UTC").map(Number).includes(21));
    assert.deepEqual(localTimeNumbers("not a time", "UTC"), []);
  });
});
