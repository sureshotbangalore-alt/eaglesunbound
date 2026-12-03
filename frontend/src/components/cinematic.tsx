'use client';
import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useMotionPaused } from '@/lib/motion-preference';

/* Cinematic motion pieces: a one-time brand intro, a route-change wipe. All are decorative (aria-hidden) and stop when motion is paused or reduced. */

/** Brand intro, once per browser session: the logo and name appear, the curtain lifts. It never blocks clicks. */
export function IntroReveal() {
  const paused = useMotionPaused();
  const path = usePathname();
  const [show, setShow] = useState(false);
  useEffect(() => {
    // only when a visit starts on the home page, so visitors arriving at booking or contact pages are never delayed
    if (paused || path !== '/') return;
    let seen = false; try { seen = sessionStorage.getItem('eu.intro') === '1'; sessionStorage.setItem('eu.intro', '1'); } catch { seen = true; }
    if (seen) return;
    setShow(true); const timer = setTimeout(() => setShow(false), 3700); return () => clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paused]);
  if (!show) return null;
  const letters = (word: string, offset: number) => word.split('').map((ch, i) => <i key={i} style={{ animationDelay: `${1.45 + (offset + i) * 0.045}s` }}>{ch}</i>);
  return (
    <div className="intro-reveal" aria-hidden="true">
      <div className="intro-contours" />
      <span className="intro-corner c1" /><span className="intro-corner c2" /><span className="intro-corner c3" /><span className="intro-corner c4" />
      <div className="intro-scan" />
      <p className="intro-coords">12.79°N · 77.42°E &nbsp;/&nbsp; KANAKAPURA ROAD, BENGALURU</p>
      <div className="intro-logo">
        <svg className="intro-ring" viewBox="0 0 200 200"><circle cx="100" cy="100" r="92" /><circle cx="100" cy="100" r="80" className="inner" /></svg>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <span className="intro-logo-img"><img src="/assets/eagles-unbound-logo.png" alt="" width={266} height={102} /><span className="intro-sheen" /></span>
      </div>
      <div className="intro-name"><span>{letters('EAGLES', 0)}</span><span>{letters('UNBOUND', 7)}</span></div>
      <div className="intro-rule" />
      <p className="intro-tag">Military spirit · South Indian soul</p>
    </div>
  );
}

/** A tactical wipe across the screen whenever the page changes. */
export function RouteWipe() {
  const path = usePathname();
  const first = useRef(true);
  const [key, setKey] = useState(0);
  const paused = useMotionPaused();
  useEffect(() => { if (first.current) { first.current = false; return; } setKey(k => k + 1); }, [path]);
  if (paused || key === 0) return null;
  return <div key={key} className="route-wipe" aria-hidden="true"><span /><span /><i>{path === '/' ? 'HOME' : path.slice(1).replace(/-/g, ' ').toUpperCase()}</i></div>;
}
