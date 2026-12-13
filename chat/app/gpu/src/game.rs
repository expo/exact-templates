// The wire format is deliberately small. The model describes a course.
// Only this simulation decides where objects go and what a tap does.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Sky {
    Sunset,
    Aurora,
    Orbit,
}

pub struct Course {
    pub sky: Sky,
    pub seed: u32,
    pub speed: f32,
    pub rings: Vec<i32>,
    pub maze: Option<Maze>,
}

impl Course {
    pub fn read(spec: &str) -> Self {
        let mut parts = spec.split('/');
        let maze = parts.next() == Some("maze");
        let sky = match parts.next() {
            Some("aurora") => Sky::Aurora,
            Some("orbit") => Sky::Orbit,
            _ => Sky::Sunset,
        };
        let seed = parts.next().and_then(|v| v.parse().ok()).unwrap_or(1);
        let tier = match parts.next() {
            Some("easy") => 0,
            Some("hard") => 2,
            _ => 1,
        };
        let mut rings = vec![0];
        for c in parts.next().unwrap_or("").bytes().take(23) {
            let lane = match c {
                b'L' => -1,
                b'R' => 1,
                _ => 0,
            };
            rings.push(lane);
        }
        if rings.len() < 6 {
            rings.extend([-1, 0, 1, 0, -1, 1, 0]);
        }
        Self {
            sky,
            seed,
            speed: [6.4, 9.0, 12.0][tier],
            rings,
            maze: maze.then(|| Maze::new(5 + tier * 2, seed)),
        }
    }

    pub fn obstacle(&self, gate: usize) -> Option<i32> {
        if gate < 2 {
            return None;
        }
        let other = (self.rings[gate] + 1 + (mix(self.seed ^ gate as u32) % 2) as i32 + 1) % 3 - 1;
        Some(other)
    }
}

pub fn mix(mut x: u32) -> u32 {
    x = (x ^ (x >> 16)).wrapping_mul(0x7feb352d);
    x = (x ^ (x >> 15)).wrapping_mul(0x846ca68b);
    x ^ (x >> 16)
}

pub struct Maze {
    pub size: usize,
    pub path: Vec<bool>,
    pub gems: Vec<usize>,
    pub player: usize,
    pub from: usize,
    pub elapsed: f32,
    pending: Option<(i32, i32)>,
}

impl Maze {
    fn new(size: usize, seed: u32) -> Self {
        // Carve a spanning tree of rooms two tiles apart. Put jewels in
        // three distant rooms, including on branches off the central path.
        let mut path = vec![false; size * size];
        let mut stack = vec![0];
        let mut key = seed;
        path[0] = true;
        while let Some(&cell) = stack.last() {
            let x = cell % size;
            let y = cell / size;
            key = mix(key.wrapping_add(1));
            let next = (0..4).find_map(|i| {
                let n = match (i + key % 4) % 4 {
                    0 if x + 2 < size => cell + 2,
                    1 if y + 2 < size => cell + 2 * size,
                    2 if x >= 2 => cell - 2,
                    3 if y >= 2 => cell - 2 * size,
                    _ => return None,
                };
                (!path[n]).then_some(n)
            });
            if let Some(n) = next {
                path[n] = true;
                path[(n + cell) / 2] = true;
                stack.push(n);
            } else {
                stack.pop();
            }
        }
        Self {
            size,
            path,
            gems: vec![size - 1, size * (size - 1), size * size - 1],
            player: 0,
            from: 0,
            elapsed: 1.,
            pending: None,
        }
    }
    pub fn pos(&self, cell: usize) -> (f32, f32) {
        let mid = (self.size / 2) as f32;
        (
            (cell % self.size) as f32 - mid,
            (cell / self.size) as f32 - mid,
        )
    }
    fn step(&mut self, dx: i32, dy: i32) {
        if self.elapsed < 1. {
            // The last direction requested during a roll starts on landing.
            self.pending = Some((dx, dy));
            return;
        }
        let n = self.size as i32;
        let x = self.player as i32 % n + dx;
        let y = self.player as i32 / n + dy;
        if (0..n).contains(&x) && (0..n).contains(&y) && self.path[(y * n + x) as usize] {
            self.from = self.player;
            self.player = (y * n + x) as usize;
            self.elapsed = 0.;
        }
    }
}

#[derive(Default)]
pub struct Run {
    pub time: f32,
    pub lane: i32,
    pub offset: f32,
    velocity: f32,
    pub passed: usize,
    pub score: usize,
    pub damage: usize,
    pub hit: f32,
    pub spark: f32,
    pub finished: bool,
}

pub fn distance(index: usize) -> f32 {
    10. + 12. * index as f32
}

impl Run {
    pub fn steer(&mut self, level: &mut Course, dx: i32, dy: i32) {
        if self.finished {
            return;
        }
        if let Some(maze) = &mut level.maze {
            maze.step(dx, dy)
        } else {
            self.lane = (self.lane + dx).clamp(-1, 1);
        }
    }

    pub fn tick(&mut self, level: &mut Course, dt: f32) -> Option<String> {
        if self.finished {
            return None;
        }
        self.time += dt;
        self.hit = (self.hit - dt * 2.).max(0.);
        self.spark = (self.spark - dt * 2.5).max(0.);
        if let Some(maze) = &mut level.maze {
            if maze.elapsed >= 1. {
                return None;
            }
            maze.elapsed = (maze.elapsed + dt * 6.8).min(1.);
            if maze.elapsed < 1. {
                return None;
            }
            let landed = maze.player;
            if let Some(at) = maze.gems.iter().position(|&c| c == landed) {
                maze.gems.swap_remove(at);
                self.score += 1;
                self.spark = 1.;
                self.finished = maze.gems.is_empty();
            }
            if let Some((dx, dy)) = maze.pending.take() {
                if !self.finished {
                    maze.step(dx, dy)
                }
            }
            return Some(if self.finished {
                "wonAll gems found".into()
            } else {
                format!("{} / 3 gems", self.score)
            });
        }
        // Critically damped steering. Integrate at a bounded time step so
        // the capture radius does not depend on the display's refresh rate.
        self.velocity += ((self.lane as f32 - self.offset) * 310. - self.velocity * 34.) * dt;
        self.offset += self.velocity * dt;
        if self.time * level.speed < distance(self.passed) {
            return None;
        }
        if (self.offset - level.rings[self.passed] as f32).abs() < 0.44 {
            self.score += 1;
            self.spark = 1.;
        } else if level
            .obstacle(self.passed)
            .is_some_and(|n| (self.offset - n as f32).abs() < 0.42)
        {
            self.damage += 1;
            self.hit = 1.;
        }
        self.passed += 1;
        let total = level.rings.len();
        self.finished = self.damage >= 3 || self.passed == total;
        let score = format!("{} / {total} rings", self.score);
        Some(if self.finished {
            if self.damage < 3 && self.score * 2 >= total {
                format!("won{score}")
            } else {
                format!("lost{score}")
            }
        } else {
            format!("{score}  ·  {} shields", 3 - self.damage)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn even_the_fastest_course_allows_crossing_both_lanes_between_gates() {
        let mut course = Course::read("flight/aurora/41/hard/LRLRLRLRLRLR");
        let mut run = Run::default();
        for gate in 0..course.rings.len() {
            let lane = course.rings[gate];
            assert_ne!(course.obstacle(gate), Some(lane));
            for _ in 0..(lane - run.lane).abs() {
                run.steer(&mut course, (lane - run.lane).signum(), 0);
            }
            let result = (0..130)
                .find_map(|_| run.tick(&mut course, 1. / 120.))
                .unwrap();
            assert_eq!(run.score, gate + 1);
            if gate + 1 == course.rings.len() {
                assert_eq!(result, "won13 / 13 rings");
            }
        }
    }

    #[test]
    fn every_gem_can_be_collected_by_steering_from_the_start() {
        for difficulty in ["easy", "normal", "hard"] {
            for seed in [0, 1, 237, 3987, u32::MAX] {
                let mut course = Course::read(&format!("maze/orbit/{seed}/{difficulty}"));
                let mut run = Run::default();
                let mut result = String::new();
                for _ in 0..3 {
                    let maze = course.maze.as_ref().unwrap();
                    let mut stack = vec![(maze.player, vec![])];
                    let mut seen = vec![false; maze.path.len()];
                    let moves = loop {
                        let (cell, steps) = stack.pop().expect("a reachable gem");
                        if maze.gems.contains(&cell) {
                            break steps;
                        }
                        seen[cell] = true;
                        for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
                            let x = (cell % maze.size).wrapping_add_signed(dx);
                            let y = (cell / maze.size).wrapping_add_signed(dy);
                            if x < maze.size && y < maze.size {
                                let next = y * maze.size + x;
                                if maze.path[next] && !seen[next] {
                                    let mut path = steps.clone();
                                    path.push((dx as i32, dy as i32));
                                    stack.push((next, path));
                                }
                            }
                        }
                    };
                    for (x, y) in moves {
                        run.steer(&mut course, x, y);
                        result = (0..20)
                            .find_map(|_| run.tick(&mut course, 1. / 120.))
                            .unwrap();
                    }
                }
                assert_eq!(result, "wonAll gems found");
                assert_eq!(run.score, 3);
            }
        }
    }
}
