mod game;
mod scene;

use exact_gpu::{
    json, wgpu::*, Frame, InputEvent, Lifecycle, PointerPhase, Registry, Surface, SurfaceError,
    Value,
};
use game::{Course, Run};

struct Arcade {
    gpu: Option<Graphics>,
    vertices: Vec<u8>,
    course: Course,
    run: Run,
    spec: String,
    round: f64,
    command: String,
    playing: bool,
    last: Option<f64>,
    gesture: Option<(u32, f32, f32)>,
    events: Vec<String>,
}

impl Default for Arcade {
    fn default() -> Self {
        Self {
            gpu: None,
            vertices: vec![],
            course: Course::read(""),
            run: Run::default(),
            spec: String::new(),
            round: 0.,
            command: String::new(),
            playing: false,
            last: None,
            gesture: None,
            events: vec![],
        }
    }
}

impl Arcade {
    fn steer(&mut self, key: &str) {
        if !self.playing {
            return;
        }
        let (dx, dy) = match key {
            "left" | "ArrowLeft" | "KeyA" => (-1, 0),
            "right" | "ArrowRight" | "KeyD" => (1, 0),
            "up" | "ArrowUp" | "KeyW" => (0, -1),
            "down" | "ArrowDown" | "KeyS" => (0, 1),
            _ => return,
        };
        self.run.steer(&mut self.course, dx, dy)
    }

    fn tick(&mut self, frame: &Frame) {
        if !self.playing {
            return;
        }
        let previous = self.last.replace(frame.now_ms).unwrap_or(frame.now_ms);
        let mut remaining = ((frame.now_ms - previous) * 0.001)
            .clamp(0., if frame.seekable { 60. } else { 0.1 }) as f32;
        while remaining > 0. && !self.run.finished {
            let dt = remaining.min(1. / 120.);
            if let Some(event) = self.run.tick(&mut self.course, dt) {
                self.events.push(event)
            }
            remaining -= dt;
        }
        if self.run.finished {
            self.playing = false;
        }
    }
}

impl Surface for Arcade {
    fn bind(&mut self, inputs: &[Value], _: Option<f64>) -> Result<(), SurfaceError> {
        let [spec, round, phase, command] = inputs else {
            return Err(SurfaceError(
                "arcade needs a course, round, phase and direction".into(),
            ));
        };
        let spec = json::text(spec, "course")?;
        let round = json::number(round, "round")?;
        let playing = json::text(phase, "phase")? == "play";
        let command = json::text(command, "direction")?;
        if self.round != round || self.spec != spec {
            self.spec = spec;
            self.round = round;
            self.run = Run::default();
            self.course = Course::read(&self.spec);
            self.last = None;
            self.events.clear();
            self.command = command.clone();
        }
        if self.playing != playing {
            self.playing = playing && !self.run.finished;
            self.last = None;
            self.gesture = None;
        }
        if self.command != command {
            self.steer(command.split(':').next().unwrap_or(""));
            self.command = command;
        }
        Ok(())
    }

    fn max_fps(&self) -> u32 {
        60
    }
    fn opaque(&self) -> bool {
        true
    }
    fn wants_pads(&self) -> bool {
        false
    }
    fn wants_input(&self) -> bool {
        true
    }
    fn input(&mut self, event: &InputEvent) {
        if !self.playing {
            return;
        }
        match event {
            InputEvent::Key {
                code, down: true, ..
            } => self.steer(code),
            InputEvent::Pointer {
                phase, id, x, y, ..
            } => match phase {
                PointerPhase::Down => self.gesture = Some((*id, *x, *y)),
                PointerPhase::Move => {
                    let Some((finger, start_x, start_y)) = self.gesture else {
                        return;
                    };
                    if finger != *id {
                        return;
                    }
                    let (dx, dy) = (x - start_x, y - start_y);
                    if dx.abs() >= 28. && dx.abs() > dy.abs() {
                        self.steer(if dx < 0. { "left" } else { "right" });
                        self.gesture = Some((*id, *x, *y));
                    } else if dy.abs() >= 28. && self.course.maze.is_some() {
                        self.steer(if dy < 0. { "up" } else { "down" });
                        self.gesture = Some((*id, *x, *y));
                    }
                }
                _ => self.gesture = None,
            },
            _ => {}
        }
    }
    fn messages(&mut self) -> Vec<String> {
        std::mem::take(&mut self.events)
    }
    fn lifecycle(&mut self, event: Lifecycle) {
        if matches!(event, Lifecycle::Hidden | Lifecycle::Interrupted) && self.playing {
            self.last = None;
            self.playing = false;
            self.events.push("pause".into());
        }
    }
    fn render(
        &mut self,
        frame: &Frame,
        device: &Device,
        queue: &Queue,
        enc: &mut CommandEncoder,
        target: &TextureView,
        format: TextureFormat,
    ) -> bool {
        self.tick(frame);
        let size = frame.pixels();
        if self.gpu.as_ref().is_none_or(|g| g.format != format) {
            self.gpu = Some(Graphics::new(device, format));
        }
        let graphics = self.gpu.as_mut().unwrap();
        self.vertices.clear();
        scene::draw(
            &mut self.vertices,
            size.0 as f32 / size.1 as f32,
            &self.course,
            &self.run,
        );
        if self.vertices.len() as u64 > graphics.buffer.size() {
            graphics.buffer = vertex_buffer(device, self.vertices.len().next_power_of_two() as u64);
        }
        queue.write_buffer(&graphics.buffer, 0, &self.vertices);
        if graphics.depth.as_ref().map(|v| v.0) != Some(size) {
            let tex = device.create_texture(&TextureDescriptor {
                label: Some("Arcade depth"),
                size: Extent3d {
                    width: size.0,
                    height: size.1,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: TextureFormat::Depth24Plus,
                usage: TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            });
            graphics.depth = Some((size, tex.create_view(&Default::default())));
        }
        let mut pass = enc.begin_render_pass(&RenderPassDescriptor {
            color_attachments: &[Some(RenderPassColorAttachment {
                view: target,
                depth_slice: None,
                resolve_target: None,
                ops: Operations {
                    load: LoadOp::Clear(Color::BLACK),
                    store: StoreOp::Store,
                },
            })],
            depth_stencil_attachment: Some(RenderPassDepthStencilAttachment {
                view: &graphics.depth.as_ref().unwrap().1,
                depth_ops: Some(Operations {
                    load: LoadOp::Clear(1.),
                    store: StoreOp::Discard,
                }),
                stencil_ops: None,
            }),
            ..Default::default()
        });
        pass.set_pipeline(&graphics.pipeline);
        pass.set_vertex_buffer(0, graphics.buffer.slice(..));
        pass.draw(0..(self.vertices.len() / 48) as u32, 0..1);
        self.playing
    }
    fn device_lost(&mut self) -> bool {
        self.gpu = None;
        true
    }
}

struct Graphics {
    pipeline: RenderPipeline,
    format: TextureFormat,
    buffer: Buffer,
    depth: Option<((u32, u32), TextureView)>,
}
fn vertex_buffer(device: &Device, size: u64) -> Buffer {
    device.create_buffer(&BufferDescriptor {
        label: Some("Arcade mesh"),
        size,
        usage: BufferUsages::VERTEX | BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}
impl Graphics {
    fn new(device: &Device, format: TextureFormat) -> Self {
        let module = device.create_shader_module(ShaderModuleDescriptor {
            label: Some("Arcade scene"),
            source: ShaderSource::Wgsl(include_str!("world.wgsl").into()),
        });
        let pipeline = device.create_render_pipeline(&RenderPipelineDescriptor {
            label: Some("Arcade"),
            layout: None,
            vertex: VertexState {
                module: &module,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[Some(VertexBufferLayout {
                    array_stride: 48,
                    step_mode: VertexStepMode::Vertex,
                    attributes: &vertex_attr_array![0=>Float32x4,1=>Float32x4,2=>Float32x4],
                })],
            },
            fragment: Some(FragmentState {
                module: &module,
                entry_point: Some(if format.is_srgb() {
                    "linear"
                } else {
                    "display"
                }),
                compilation_options: Default::default(),
                targets: &[Some(ColorTargetState {
                    format,
                    blend: Some(BlendState::ALPHA_BLENDING),
                    write_mask: ColorWrites::ALL,
                })],
            }),
            primitive: Default::default(),
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
            depth_stencil: Some(DepthStencilState {
                format: TextureFormat::Depth24Plus,
                depth_write_enabled: Some(true),
                depth_compare: Some(CompareFunction::LessEqual),
                stencil: Default::default(),
                bias: Default::default(),
            }),
        });
        Self {
            pipeline,
            format,
            depth: None,
            buffer: vertex_buffer(device, 512 * 1024),
        }
    }
}

pub static REGISTRY: Registry = Registry {
    surfaces: &[("arcade", 4, || Box::new(Arcade::default()))],
    shaders: &[],
};
exact_gpu::module!(REGISTRY);

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(time: f64) -> Frame {
        Frame {
            width: 330.,
            height: 240.,
            scale: 2.,
            now_ms: time,
            seekable: true,
            period_ms: 16.,
            children_generation: 0,
            shader_generation: 0,
            headroom: 1.,
        }
    }

    fn bind(surface: &mut Arcade, attempt: f64, phase: &str, command: &str) {
        surface
            .bind(
                &[
                    "flight/orbit/78/hard/LRLRLRLRLRLR".into(),
                    Value::Number(attempt),
                    phase.into(),
                    command.into(),
                ],
                None,
            )
            .unwrap();
    }

    #[test]
    fn hiding_stops_the_clock_and_replay_resets_the_run() {
        let mut game = Arcade::default();
        bind(&mut game, 1., "play", "");
        game.tick(&frame(0.));
        game.tick(&frame(910.));
        assert_eq!(game.messages(), ["1 / 13 rings  ·  3 shields"]);
        game.lifecycle(Lifecycle::Hidden);
        assert_eq!(game.messages(), ["pause"]);
        bind(&mut game, 1., "paused", "");
        game.tick(&frame(13000.));
        bind(&mut game, 1., "play", "left:0");
        game.tick(&frame(14000.));
        game.tick(&frame(15000.));
        assert_eq!(game.messages(), ["2 / 13 rings  ·  3 shields"]);
        game.tick(&frame(30000.));
        assert!(game.messages().last().unwrap().starts_with("lost"));
        bind(&mut game, 2., "play", "left:0");
        assert_eq!((game.run.score, game.run.lane, game.run.damage), (0, 0, 0));
        assert!(game.playing);
    }
}
