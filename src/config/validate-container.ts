import {
  ContainerEgress,
  ContainerRuntime,
  DEFAULT_PROXY_IMAGE,
  DEFAULT_PROXY_MEMORY,
  type ContainerSettings,
} from "./factory-config.js";

type Json = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const KEYS = new Set(["runtime", "image", "egress", "proxyImage", "proxyMemory"]);
const SIZE = /^[1-9]\d{0,5}[mg]$/u;

/** An image reference: no whitespace, no option-looking leading dash. */
const IMAGE = /^[a-z0-9][a-z0-9._/:@-]{0,254}$/u;

/**
 * The profile's `container:` mapping, checked; issues are pushed to `issues` and `undefined`
 * returned when it does not hold together. Unknown keys are errors (fail closed).
 */
export function containerOf(raw: unknown, issues: string[]): ContainerSettings | undefined {
  if (!isRecord(raw)) {
    issues.push("container must be a mapping with at least an image");
    return undefined;
  }
  const before = issues.length;
  for (const key of Object.keys(raw)) {
    if (!KEYS.has(key)) issues.push(`container.${key} is not a container setting`);
  }
  const { runtime, image, egress, proxyImage, proxyMemory } = raw;
  if (proxyMemory !== undefined && (typeof proxyMemory !== "string" || !SIZE.test(proxyMemory))) {
    issues.push('container.proxyMemory must be a size like "512m" or "1g"');
  }
  if (runtime !== undefined && !(Object.values(ContainerRuntime) as unknown[]).includes(runtime)) {
    issues.push(`container.runtime must be one of ${Object.values(ContainerRuntime).join(", ")}`);
  }
  if (typeof image !== "string" || !IMAGE.test(image)) {
    issues.push("container.image must be an image reference (the image that holds the vendor CLI)");
  }
  if (egress !== undefined && !(Object.values(ContainerEgress) as unknown[]).includes(egress)) {
    issues.push(`container.egress must be one of ${Object.values(ContainerEgress).join(", ")}`);
  }
  if (proxyImage !== undefined && (typeof proxyImage !== "string" || !IMAGE.test(proxyImage))) {
    issues.push("container.proxyImage must be an image reference");
  }
  if (issues.length > before) return undefined;
  return {
    ...(runtime === undefined ? {} : { runtime: runtime as ContainerRuntime }),
    image: image as string,
    egress: (egress as ContainerEgress | undefined) ?? ContainerEgress.Proxy,
    proxyImage: (proxyImage as string | undefined) ?? DEFAULT_PROXY_IMAGE,
    proxyMemory: (proxyMemory as string | undefined) ?? DEFAULT_PROXY_MEMORY,
  };
}
