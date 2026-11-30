import NextLink from "next/link";
import type { ComponentProps } from "react";

// Prefetch is off by default: the static host cannot answer segment prefetches and
// each one would spend a Worker request from the free daily quota.
export default function AppLink(props: ComponentProps<typeof NextLink>) {
  return <NextLink prefetch={false} {...props} />;
}
