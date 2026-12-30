/** What a job may name as the place to shape: a plain host, because it goes into a rule loaded as root. */
import { shapeScope } from "./network-shape.js";

type Check = (name: string, cond: boolean, detail?: string) => void;

export function runNetworkShapeChecks(check: Check) {
  const label = (to?: string, url?: string) => {
    try {
      return shapeScope({ params: to ? { network_to: to } : {}, targets: url ? { url } : {} } as never).label;
    } catch (e) {
      return `refused: ${(e as Error).message}`;
    }
  };
  check("a site's address is shaped by name and port", label(undefined, "https://example.com/a?b=1") === "example.com:443", label(undefined, "https://example.com/a?b=1"));
  check("a host with a port is shaped", label("10.0.0.7:8788") === "10.0.0.7:8788" && label("my_box.local:80") === "my_box.local:80");
  for (const to of ["http://$(id)/", "http://a`id`.example/", "a$(touch${IFS}x):80", "a;id", "a&id", "'a'", "x any"])
    check(`a host with characters no name has is refused: ${to}`, label(to).startsWith("refused: "), label(to));
  check("no destination is refused", label().startsWith("refused: "));
}
