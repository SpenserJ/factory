import assert from "node:assert/strict";
import { test } from "vitest";
import { dashboardLan } from "../daemon/lan.ts";

test("the dashboard follows Ethernet and Wi-Fi on the trusted subnet", () => {
  const lan = dashboardLan("192.168.2.0/24", 3000);
  const wired = { address: "192.168.2.10", family: "IPv4", internal: false };
  const wifi = { ...wired, address: "192.168.2.11" };
  const other = { ...wired, address: "192.168.20.10" };
  assert.equal(lan.address([other, wired]), wired.address);
  assert.equal(lan.address([wired, wifi]), wired.address);
  assert.equal(lan.address([other, wifi]), wifi.address);
  assert.equal(lan.address([other]), undefined);
  for (const { address } of [wired, wifi]) {
    const host = `${address}:3000`;
    assert.ok(lan.accepts(address, "192.168.2.50", host));
    assert.ok(!lan.accepts(address, other.address, host));
    assert.ok(!lan.accepts(address, "192.168.2.50", "example.org:3000"));
  }
  assert.ok(!lan.accepts(other.address, wifi.address, `${other.address}:3000`));
});

test("LAN configuration requires a network, not a host or a broader range", () => {
  for (const subnet of ["192.168.1.10", "192.168.1.10/24", "192.168.0.0/16", "127.0.0.0/24", "10.999.0.0/24"])
    assert.throws(() => dashboardLan(subnet, 3000), /lan-subnet/);
});
