export interface SwipeSample {
  x: number;
  t: number;
}

const VELOCITY_WINDOW_MS = 100;

/** px/ms over the last 100ms, so a slow drag that ends in a flick still reads as a flick. */
export function releaseVelocity(samples: readonly SwipeSample[]): number {
  const last = samples.at(-1);
  if (!last) return 0;
  const first = samples.find((sample) => last.t - sample.t <= VELOCITY_WINDOW_MS) ?? last;
  const elapsed = last.t - first.t;
  return elapsed > 0 ? (last.x - first.x) / elapsed : 0;
}
