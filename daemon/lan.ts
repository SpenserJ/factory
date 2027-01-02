import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

type Interface = { address: string; family: string; internal: boolean };

export function dashboardLan(subnet: string, port: number) {
  const network = subnet.slice(0, -3);
  if (!subnet.endsWith(".0/24") || !isIPv4(network) || network.startsWith("127.") || network.startsWith("0."))
    throw Error("Expected an IPv4 network such as 192.168.1.0/24 in lan-subnet");
  const prefix = network.slice(0, -1);

  return {
    address(interfaces: (Interface | undefined)[] = Object.values(networkInterfaces()).flat()) {
      return interfaces.find(
        (entry) => entry && !entry.internal && entry.family === "IPv4" && entry.address.startsWith(prefix),
      )?.address;
    },
    accepts(local: string | undefined, remote: string | undefined, host: string | undefined) {
      return local?.startsWith(prefix) && remote?.startsWith(prefix) && host === `${local}:${port}`;
    },
  };
}
