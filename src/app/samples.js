// The parts that come with the app, offered where a part is missing.
//
// A CAM program with nothing in it teaches nothing, and somebody looking round
// one for the first time does not always have a STEP file to hand. These are the
// ones the tests and the measurements are made on (samples/), so what the app does
// with them is known to be right.

export const SAMPLES = [
  { file: 'test-hole-plate.stl', name: 'Plate with holes', hint: '90 × 60 × 14 mm: holes in three sizes, some on a step' },
  { file: 'clamp1.stl', name: 'Clamp', hint: '78 × 80 × 29 mm: a real part, with slopes, holes and an outline' },
  { file: 'test-slope.stl', name: 'Slopes', hint: '90 × 72 × 30 mm: inclined faces, for the finishing passes' },
  { file: 'test-shaft.stl', name: 'Shaft', machine: 'turn', hint: '⌀38 × 90 mm, turned: opens on the lathe' },
];
