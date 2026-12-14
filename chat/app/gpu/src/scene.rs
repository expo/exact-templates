// The course uses world coordinates with +z forward. The chase camera uses
// perspective. The maze uses a fixed overhead view so touch directions line up.
use crate::game::{distance, mix, Course, Maze, Run, Sky};
use std::f32::consts::TAU;

type Point = [f32; 3];
type Color = [f32; 4];
const WHITE: Color = [1., 1., 1., 1.];
fn rgb(hex: u32) -> Color {
    [
        ((hex >> 16) & 255) as f32 / 255.,
        ((hex >> 8) & 255) as f32 / 255.,
        (hex & 255) as f32 / 255.,
        1.,
    ]
}
fn tint(mut c: Color, s: f32) -> Color {
    for v in &mut c[..3] {
        *v *= s
    }
    c
}
fn alpha(mut c: Color, s: f32) -> Color {
    c[3] = s;
    c
}

struct Mesh<'a> {
    bytes: &'a mut Vec<u8>,
    aspect: f32,
    pan: f32,
    board: f32,
    haze: Color,
    light: Color,
    dark: Color,
    accent: Color,
}

pub fn draw(bytes: &mut Vec<u8>, aspect: f32, level: &Course, run: &Run) {
    let (theme, light, dark, accent, haze) = match level.sky {
        Sky::Sunset => (0., 0xb456ae, 0x261647, 0x48f6ff, 0xff9179),
        Sky::Orbit => (2., 0x7959e6, 0x130f38, 0xff6ae1, 0xb66fff),
        Sky::Aurora => (1., 0x65cddd, 0x0c2b52, 0x70ffd6, 0x78e0f1),
    };
    let mut mesh = Mesh {
        bytes,
        aspect,
        pan: run.offset * 1.13,
        board: 0.,
        light: rgb(light),
        dark: rgb(dark),
        accent: rgb(accent),
        haze: rgb(haze),
    };
    for [x, y] in [[-1., -1.], [3., -1.], [-1., 3.]] {
        mesh.vertex(
            [x, y, 0.99999, 1.],
            [aspect, theme, run.time, -1.],
            [x, y, level.maze.is_some() as u8 as f32, 0.],
        );
    }
    if let Some(maze) = &level.maze {
        mesh.labyrinth(maze, run)
    } else {
        mesh.flight(level, run)
    }
}

impl Mesh<'_> {
    fn vertex(&mut self, p: Color, c: Color, data: Color) {
        for value in [p, c, data] {
            for v in value {
                self.bytes.extend_from_slice(&v.to_le_bytes())
            }
        }
    }

    fn projection(&self, [x, y, z]: Point) -> Color {
        if self.board > 0. {
            let scale = self.board;
            let depth = 16. + z * 0.48 - y * 0.9;
            let w = depth / 16.;
            return [
                scale * x / self.aspect,
                scale * (z * 0.84 + y * 0.54) + 0.116,
                w - 0.5,
                w,
            ];
        }
        let w = z + 6.5;
        [
            (x - self.pan) * (1.76 / self.aspect).min(1.58),
            (y - 3.85) * 1.84 + w * 0.31,
            w - 0.24,
            w,
        ]
    }
    fn triangle(&mut self, points: [Point; 3], paint: Color) {
        for p in points {
            let mut c = paint;
            if self.board == 0. {
                let fog = ((p[2] - 8.) / 91.).clamp(0., 0.93);
                for (v, sky) in c[..3].iter_mut().zip(self.haze) {
                    *v += (sky - *v) * fog
                }
            }
            self.vertex(self.projection(p), c, [0.; 4]);
        }
    }
    fn quad(&mut self, a: Point, b: Point, c: Point, d: Point, color: Color) {
        self.triangle([a, b, c], color);
        self.triangle([a, c, d], color);
    }
    fn sprite(&mut self, p: Point, w: f32, h: f32, mut c: Color, ball: bool) {
        let [x, y, z, d] = self.projection(p);
        let s = if self.board == 0. { 1.84 } else { self.board };
        let opacity = c[3];
        c[3] = if ball { 3. } else { 2. };
        for [u, v] in [
            [-1., -1.],
            [1., -1.],
            [1., 1.],
            [-1., -1.],
            [1., 1.],
            [-1., 1.],
        ] {
            self.vertex(
                [x + u * w * s / self.aspect, y + v * h * s, z, d],
                c,
                [u, v, opacity, 0.],
            );
        }
    }
    fn tile(&mut self, [x, y, z]: Point, w: f32, h: f32, d: f32, top: Color, side: Color) {
        let (l, r, b, f) = (x - w, x + w, z - d, z + d);
        self.quad([l, y, b], [r, y, b], [r, y, f], [l, y, f], top);
        self.quad([l, y, b], [r, y, b], [r, y - h, b], [l, y - h, b], side);
        let e = if x > 0. { l } else { r };
        self.quad(
            [e, y, b],
            [e, y, f],
            [e, y - h, f],
            [e, y - h, b],
            tint(side, 0.7),
        );
    }

    fn crystal(&mut self, [x, y, z]: Point, w: f32, h: f32, angle: f32, c: Color) {
        let point = |i: f32| {
            let (u, v) = (angle + i * TAU / 5.).sin_cos();
            [x + w * u, y, z + w * v]
        };
        for i in 0..5 {
            let (a, b) = (point(i as f32), point(i as f32 + 1.));
            let light = 0.96 + 0.38 * (angle + i as f32 * TAU / 5.).cos();
            self.triangle([a, b, [x, y + h, z]], tint(c, light));
            self.triangle([a, b, [x, y - h, z]], tint(c, light * 0.56));
        }
    }

    fn landscape(&mut self, level: &Course, travel: f32) {
        for side in [-1., 1.] {
            for i in 0..21 {
                let k = (travel / 5.) as u32 + i;
                let seed = mix(level
                    .seed
                    .wrapping_add(k.wrapping_mul(13))
                    .wrapping_add(if side > 0. { 333 } else { 0 }));
                let z = k as f32 * 5. - travel;
                let w = 3. + (seed % 5) as f32;
                let x = side * (6.8 + w + ((seed >> 5) % 9) as f32);
                let h = 2. + ((seed >> 10) % 15) as f32;
                let peak = [x + w * 0.21, h, z];
                let base = |t: f32| [x + t.cos() * w, -0.15, z + t.sin() * w];
                for n in 0..6 {
                    let angle = n as f32 * TAU / 6.;
                    let (a, b) = (base(angle), base(angle + TAU / 6.));
                    let lit = (0.55 + 0.35 * angle.cos()) * (0.58 + 0.18 * side);
                    let c = if n == 3 {
                        self.dark
                    } else {
                        tint(self.light, lit)
                    };
                    self.triangle([a, b, peak], c);
                    if h > 8. {
                        let snow = |p: Point| {
                            [
                                p[0] * 0.23 + peak[0] * 0.77,
                                h * 0.77 + 0.02,
                                p[2] * 0.23 + z * 0.77,
                            ]
                        };
                        self.triangle([snow(a), snow(b), peak], tint(self.haze, lit + 0.35));
                    }
                }
                if seed.is_multiple_of(3) {
                    self.crystal(
                        [x * 0.64, h + 1., z],
                        0.52,
                        1.3,
                        side,
                        tint(self.accent, 0.96),
                    );
                }
            }
        }
    }

    fn flight(&mut self, level: &Course, run: &Run) {
        let travel = level.speed * run.time;
        self.landscape(level, travel);
        for i in 0..24 {
            let z = i as f32 * 4. - 5. - travel.rem_euclid(4.);
            let near = z.max(-6.25);
            let far = z + 4.;
            if far <= near {
                continue;
            }
            let (light, accent, dark, haze) = (self.light, self.accent, self.dark, self.haze);
            let mut strip = |x: f32, w: f32, y: f32, end: f32, c: Color| {
                if end > near {
                    self.quad(
                        [x - w, y, near],
                        [x + w, y, near],
                        [x + w, y, end],
                        [x - w, y, end],
                        c,
                    )
                }
            };
            strip(0., 4.62, 0., far, alpha(dark, 0.84));
            strip(0., 4.62, 0.01, near + 0.028, tint(light, 0.58));
            for side in [-1., 1.] {
                strip(side * 4.59, 0.061, 0.03, far, accent);
                strip(side * 4.35, 0.036, 0.019, far, light);
                strip(side * 1.4, 0.026, 0.015, far, tint(light, 0.89));
                strip(side * 1.4, 0.033, 0.028, near + 1.1, tint(haze, 1.4));
            }
            if z > -4. {
                for side in [-1., 1.] {
                    self.tile(
                        [side * 4.89, 0.68, z],
                        0.13,
                        0.75,
                        0.19,
                        self.accent,
                        self.light,
                    );
                    self.tile(
                        [side * 4.89, 0.73, z],
                        0.15,
                        0.13,
                        0.215,
                        WHITE,
                        self.accent,
                    );
                }
            }
        }
        for (index, lane) in level.rings.iter().enumerate().skip(run.passed) {
            let z = distance(index) - travel;
            if z > 86. {
                break;
            }
            self.ring(*lane as f32 * 2.8, z, run.time);
            if let Some(bad) = level.obstacle(index) {
                let x = bad as f32 * 2.8;
                self.crystal([x, 1.25, z], 0.84, 1.3, run.time * 1.2, rgb(0xff224a));
                self.crystal([x, 1.4, z], 0.91, 0.16, run.time, rgb(0xff8b6c));
                self.sprite(
                    [x, 1.3, z - 0.91],
                    1.35,
                    1.7,
                    alpha(rgb(0xff2361), 0.44),
                    false,
                );
            }
        }
        self.ship(run);
    }

    fn ring(&mut self, x: f32, z: f32, t: f32) {
        let point = |i: f32, r: f32, d: f32| {
            let (u, v) = (TAU * i / 40.).sin_cos();
            [x + u * r, 1.44 + v * r, z + d]
        };
        for i in 0..40 {
            let (a, b) = (i as f32, i as f32 + 1.);
            let c = if i % 10 < 2 { WHITE } else { rgb(0xffcc35) };
            self.quad(
                point(a, 1.12, -0.16),
                point(b, 1.12, -0.16),
                point(b, 1.12, 0.16),
                point(a, 1.12, 0.16),
                rgb(0xff7631),
            );
            self.quad(
                point(a, 0.91, -0.16),
                point(b, 0.91, -0.16),
                point(b, 0.91, 0.16),
                point(a, 0.91, 0.16),
                rgb(0xff9834),
            );
            self.quad(
                point(a, 0.91, -0.16),
                point(b, 0.91, -0.16),
                point(b, 1.12, -0.16),
                point(a, 1.12, -0.16),
                c,
            );
            self.quad(
                point(a, 0.91, -0.17),
                point(b, 0.91, -0.17),
                point(b, 0.96, -0.17),
                point(a, 0.96, -0.17),
                WHITE,
            );
        }
        self.crystal([x, 1.44, z], 0.27, 0.48, t * 2., rgb(0xffdd42));
        self.sprite(
            [x, 1.44, z - 0.4],
            1.45,
            1.45,
            alpha(rgb(0xffc83a), 0.4),
            false,
        );
    }

    fn ship(&mut self, run: &Run) {
        let offset = run.offset * 2.8;
        let (sin, cos) = ((run.offset - run.lane as f32) * 0.48).sin_cos();
        let point = |x: f32, y: f32, z: f32| {
            [
                offset + x * cos - y * sin,
                1.18 + x * sin + y * cos + 0.053 * (run.time * 4.).sin(),
                z,
            ]
        };
        self.sprite(
            [offset, 0.05, 0.],
            2.45,
            0.34,
            alpha(rgb(0x05011d), 0.93),
            false,
        );
        let hull = if run.hit > 0.3 {
            rgb(0xff4463)
        } else {
            rgb(0xe8eeff)
        };
        for s in [-1., 1.] {
            let nose = point(0., 0., 1.68);
            let top = point(0., 0.42, -0.34);
            let edge = point(s * 0.46, -0.08, -0.66);
            let tail = point(0., -0.16, -0.98);
            let tip = point(s * 1.49, -0.01, -0.99);
            let joint = point(s * 0.4, 0.12, -0.08);
            let light = if s > 0. { 0.83 } else { 1. };
            self.triangle([nose, edge, top], tint(hull, light));
            self.triangle([top, edge, tail], rgb(0x49537f));
            self.triangle([nose, tip, joint], tint(hull, light));
            self.triangle([tip, edge, joint], rgb(0x7473bf));
            self.triangle(
                [tip, point(s * 1.42, 0.53, -1.1), point(s * 1.05, 0., -0.59)],
                self.accent,
            );
            self.triangle(
                [
                    point(s * 0.87, 0.056, -0.29),
                    tip,
                    point(s * 0.94, 0.04, -0.56),
                ],
                rgb(0xfa457f),
            );
            self.triangle(
                [
                    point(0., 0.56, -0.13),
                    point(s * 0.34, 0.17, -0.32),
                    point(0., 0.18, 1.12),
                ],
                rgb(0x27579f),
            );
            self.triangle(
                [point(0., 0.56, -0.13), point(s * 0.34, 0.17, -0.32), top],
                rgb(0x49e8fc),
            );
            let plume = point(s * 0.94, -0.43, -3.8);
            for (width, color) in [(0.19, rgb(0x238bef)), (0.1, rgb(0x77fcff))] {
                self.triangle(
                    [
                        point(s * 0.55 - width, 0., -0.76),
                        point(s * 0.55 + width, 0., -0.76),
                        plume,
                    ],
                    color,
                );
            }
            self.sprite(
                point(s * 0.55, 0.02, -0.83),
                0.15,
                0.095,
                rgb(0xa0feff),
                true,
            );
            self.sprite(
                point(s * 0.55, 0.02, -0.85),
                0.54,
                0.42,
                alpha(rgb(0x47edff), 0.84),
                false,
            );
        }
        let burst = run.spark.max(run.hit);
        if burst > 0. {
            for i in 0..20 {
                let (x, y) = (i as f32 * TAU / 20.).sin_cos();
                let r = 0.54 + (1. - burst) * 2.4;
                self.crystal(
                    [offset + r * x, 1.25 + r * y, -0.31],
                    burst * 0.12,
                    burst * 0.21,
                    run.time,
                    if run.hit > 0. {
                        rgb(0xff5261)
                    } else {
                        rgb(0xffe756)
                    },
                );
            }
        }
    }

    fn labyrinth(&mut self, m: &Maze, run: &Run) {
        self.board = (1.60 * self.aspect).min(1.62) / m.size as f32;
        let half = m.size as f32 * 0.5;
        self.tile(
            [0., -0.07, 0.],
            half + 0.12,
            0.6,
            half + 0.12,
            self.dark,
            tint(self.dark, 0.8),
        );
        self.tile(
            [0., -0.37, 0.],
            half + 0.13,
            0.055,
            half + 0.13,
            self.accent,
            self.accent,
        );
        for (cell, open) in m.path.iter().enumerate() {
            let (x, y) = m.pos(cell);
            if *open {
                self.tile(
                    [x, 0., -y],
                    0.48,
                    0.09,
                    0.48,
                    tint(self.light, 0.55),
                    self.dark,
                );
            } else {
                self.tile(
                    [x, 0.56, -y],
                    0.499,
                    0.62,
                    0.499,
                    self.light,
                    tint(self.dark, 1.27),
                );
                self.tile(
                    [x, 0.59, -y],
                    0.48,
                    0.08,
                    0.48,
                    tint(self.haze, 1.09),
                    self.accent,
                );
            }
        }
        for &cell in &m.gems {
            let (x, y) = m.pos(cell);
            self.crystal(
                [x, 0.5 + 0.072 * (run.time * 3. + x).sin(), -y],
                0.34,
                0.43,
                run.time * 1.8,
                rgb(0xffc424),
            );
            self.sprite(
                [x, 0.77, -y - 0.17],
                0.75,
                0.72,
                alpha(rgb(0xffda48), 0.64),
                false,
            );
        }
        let (px, py) = m.pos(m.player);
        let (fx, fy) = m.pos(m.from);
        let t = m.elapsed * m.elapsed * (3. - 2. * m.elapsed);
        let (x, y) = (fx + t * (px - fx), fy + t * (py - fy));
        self.sprite([x, 0.03, -y], 0.52, 0.48, alpha(self.dark, 0.84), false);
        self.sprite([x, 0.43, -y], 0.397, 0.397, rgb(0x68fcff), true);
        self.sprite([x, 0.45, -y], 0.77, 0.77, alpha(self.accent, 0.38), false);
    }
}
