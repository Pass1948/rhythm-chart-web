import { BufferAttribute, BufferGeometry, DynamicDrawUsage, Mesh, type Material } from 'three';

interface RibbonPoint {
  x: number;
  y: number;
  scale: number;
  round: boolean;
}

const ROUND_SEGMENTS = 16;

/** Variable-width strip using the classic hold materials, with round ends and corners. */
export class SlideRibbon {
  readonly geometry = new BufferGeometry();
  readonly mesh: Mesh;
  private position = new BufferAttribute(new Float32Array(0), 3);
  private vertices = 0;

  constructor(material: Material, order: number) {
    this.mesh = new Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = order;
  }

  draw(points: readonly RibbonPoint[], material: Material, radius: number): void {
    this.vertices = 0;
    const needed = (points.length - 1) * 6 + points.filter((point) => point.round).length * ROUND_SEGMENTS * 3;
    if (needed > this.position.count) {
      this.geometry.dispose();
      this.position = new BufferAttribute(new Float32Array(needed * 3), 3).setUsage(DynamicDrawUsage);
      this.geometry.setAttribute('position', this.position);
    }
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1]!;
      const b = points[i]!;
      const from = a.round ? a : points[Math.max(0, i - 2)]!;
      const to = b.round ? b : points[Math.min(points.length - 1, i + 1)]!;
      const [ax, ay] = this.side(from, b, a.scale * radius);
      const [bx, by] = this.side(a, to, b.scale * radius);
      this.add(a.x - ax, a.y - ay);
      this.add(a.x + ax, a.y + ay);
      this.add(b.x + bx, b.y + by);
      this.add(a.x - ax, a.y - ay);
      this.add(b.x + bx, b.y + by);
      this.add(b.x - bx, b.y - by);
    }
    for (const point of points) {
      if (!point.round) continue;
      const r = point.scale * radius;
      for (let i = 0; i < ROUND_SEGMENTS; i += 1) {
        const a = i * 2 * Math.PI / ROUND_SEGMENTS;
        const b = (i + 1) * 2 * Math.PI / ROUND_SEGMENTS;
        this.add(point.x, point.y);
        this.add(point.x + Math.cos(a) * r, point.y + Math.sin(a) * r);
        this.add(point.x + Math.cos(b) * r, point.y + Math.sin(b) * r);
      }
    }
    this.geometry.setDrawRange(0, this.vertices);
    this.position.needsUpdate = true;
    this.mesh.visible = this.vertices > 0;
    this.mesh.material = material;
  }

  private add(x: number, y: number): void {
    this.position.setXYZ(this.vertices++, x, y, 0);
  }

  private side(a: RibbonPoint, b: RibbonPoint, radius: number): [number, number] {
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return [(a.y - b.y) * radius / length, (b.x - a.x) * radius / length];
  }
}
