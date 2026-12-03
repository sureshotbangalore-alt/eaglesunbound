import NextLink from 'next/link';
import type { ComponentProps } from 'react';

// next/link without automatic prefetching. Every page is rendered on demand (force-dynamic), so each prefetch of a link that
// scrolls into view is a full server render: one home-page visit caused about 11 of them, multiplying server load on the
// shared host. Pages still load on click; pass prefetch explicitly to opt a single link back in.
export default function Link(props: ComponentProps<typeof NextLink>) {
  return <NextLink prefetch={false} {...props} />;
}
