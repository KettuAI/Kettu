// The light behind New session's composer. It spills from the composer's edge, further where a
// slow noise swells, and its colors run from cool to warm along an axis that turns slowly.

export const GLOW_VERTEX = `#version 300 es
void main() {
  vec2 corner = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(corner, 0.0, 1.0);
}`

export const GLOW_FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uSize;      // the page, in CSS px
uniform float uScale;    // drawn pixels per CSS px
uniform vec4 uBox;       // the composer: center, half size
uniform vec3 uPointer;   // position, presence
uniform vec3 uColors[4]; // cool to warm
uniform float uTime;
uniform float uOpen;     // 0 gathered at the composer, 1 spread
uniform float uStrength;
out vec4 outColor;

float hash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
vec3 gradient(vec3 p) {
  p = vec3(dot(p, vec3(127.1, 311.7, 74.7)), dot(p, vec3(269.5, 183.3, 246.1)),
           dot(p, vec3(113.5, 271.9, 124.6)));
  return -1.0 + 2.0 * fract(sin(p) * 43758.5453);
}
float corner(vec3 cell, vec3 f, vec3 o) { return dot(gradient(cell + o), f - o); }
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p), u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 k = vec2(0.0, 1.0);
  return mix(mix(mix(corner(i, f, k.xxx), corner(i, f, k.yxx), u.x),
                 mix(corner(i, f, k.xyx), corner(i, f, k.yyx), u.x), u.y),
             mix(mix(corner(i, f, k.xxy), corner(i, f, k.yxy), u.x),
                 mix(corner(i, f, k.xyy), corner(i, f, k.yyy), u.x), u.y), u.z);
}
float roundBox(vec2 p, vec2 halfSize, float radius) {
  vec2 q = abs(p) - halfSize + radius;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
}
// Neighbors on the color wheel, so a blend never turns gray.
vec3 palette(float x) {
  return x < 0.4 ? mix(uColors[0], uColors[1], smoothstep(0.0, 0.4, x))
       : x < 0.72 ? mix(uColors[1], uColors[2], smoothstep(0.4, 0.72, x))
       : mix(uColors[2], uColors[3], smoothstep(0.72, 1.0, x));
}
void main() {
  vec2 p = vec2(gl_FragCoord.x, uSize.y * uScale - gl_FragCoord.y) / uScale;
  float unit = uBox.z / 320.0;
  vec2 q = (p - uBox.xy) / unit;
  vec2 lean = (uPointer.xy - uBox.xy) / unit * uPointer.z;
  float t = uTime * 0.32;

  float swell = noise(vec3(q / 330.0, t * 0.5)) + 0.3 * noise(vec3(q / 170.0, t * 0.7 + 5.0));
  float toward = dot(q, lean) / (length(q) * length(lean) + 1.0);
  float reach = (104.0 + 105.0 * swell + 34.0 * toward * uPointer.z) * mix(0.35, 1.0, uOpen);
  float away = max(roundBox(p - uBox.xy, uBox.zw, 16.0) / unit, 0.0);
  float edge = exp(-pow(away / max(reach, 44.0), 1.1));
  vec2 wide = q / vec2(560.0, 330.0);
  float alpha = edge * 0.36 + exp(-dot(wide, wide) * 1.6) * 0.10;
  // Lighter under the list below the composer.
  alpha *= mix(1.0, 0.62, smoothstep(40.0, 150.0, q.y) * smoothstep(620.0, 120.0, abs(q.x)));

  float turn = 0.35 * sin(t * 0.35) + 0.25;
  float along = dot(q / vec2(400.0, 260.0), vec2(cos(turn), sin(turn)));
  along += 0.75 * noise(vec3(q / 420.0, t * 0.4 + 11.0));
  vec3 color = palette(smoothstep(-1.15, 1.15, along));

  // A fine grain gives it a surface, and the last step hides the bands of eight-bit color.
  alpha *= uStrength * (1.0 + (hash(vec3(floor(gl_FragCoord.xy), 7.0)) - 0.5) * 0.10);
  alpha = clamp(alpha + (hash(vec3(gl_FragCoord.xy, 1.0)) - 0.5) / 255.0 * step(0.004, alpha), 0.0, 1.0);
  outColor = vec4(color * alpha, alpha);
}`
