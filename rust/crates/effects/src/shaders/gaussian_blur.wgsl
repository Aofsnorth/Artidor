struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) tex_coord: vec2f,
}

struct EffectUniforms {
    resolution: vec2f,
    direction: vec2f,
    scalars: vec4f,
}

@group(0) @binding(0) var input_texture: texture_2d<f32>;
@group(0) @binding(1) var input_sampler: sampler;
@group(1) @binding(0) var<uniform> uniforms: EffectUniforms;

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let texel_size = vec2f(1.0, 1.0) / uniforms.resolution;
    let sigma = max(uniforms.scalars.x, 0.0001);
    let step_size = max(uniforms.scalars.y, 0.0001);

    // The kernel is renormalized by total_weight below, so taps beyond
    // ~3 sigma (under 0.3% of the mass) only cost samples + exp() calls.
    // Bound the sampled range to that radius; at common sigmas this skips
    // roughly two thirds of the 61 taps.
    let tap_radius = i32(clamp(ceil(3.0 * sigma / step_size), 1.0, 30.0));

    var color = vec4f(0.0, 0.0, 0.0, 0.0);
    var total_weight = 0.0;

    for (var index = -30; index <= 30; index = index + 1) {
        if (index < -tap_radius || index > tap_radius) {
            continue;
        }
        let position = f32(index) * step_size;
        let weight = exp(-(position * position) / (2.0 * sigma * sigma));
        let sample_uv = input.tex_coord + (texel_size * uniforms.direction * position);
        color = color + textureSample(input_texture, input_sampler, sample_uv) * weight;
        total_weight = total_weight + weight;
    }

    return color / total_weight;
}
