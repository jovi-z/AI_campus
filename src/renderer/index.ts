import type { Atlas, MapDocument } from 'town-shared/mapDocument'
import { CONCERT_STAGE, meetingSigns, type CampusActivity } from 'town-shared/activities'
import type { CampusWeather, ResidentEntry, VillagerLook } from 'town-shared/protocol'
import { lookKey } from 'town-shared/portraits'
import { el } from 'town-shared/svg'
import { ThoughtBubbles } from './bubbles'
import { MapCamera } from './camera'
import { overlaps, placeName, type Rect } from './placement'
import { OUTDOOR_SPACE, PIXEL } from './grid'
import { campusProps } from './campusProps'
import { DEFAULT_PITCH, PITCH_MAX } from './hd2d/layout'
import type { PropPlacement } from './hd2d/props'
import type { HdScene } from './hd2d/scene'
import { OY, VILLAGER_HALF, VILLAGER_HEIGHT, VILLAGER_SCALE, villagerPortrait } from './hd2d/villagerSprite'
import { campusCity, type CityLayout, type DistrictId } from './cityLayout'
import { groundOf } from './pixel/terrain'
import { RoomCovers, RoomPeek } from './rooms'
import { village } from './themes/village'
import { standUpright } from './upright'
import './scene.css'

export type { MapDocument, ResidentEntry, VillagerLook }
export { campusProps }
export type { RosterMember } from 'town-shared/protocol'
export type CameraPreset = 'street' | 'overhead' | 'center' | 'city'
type Point = [number, number]
type Insets = { top: number; right: number; bottom: number; left: number }

export function studentPortrait(look: VillagerLook) {
  return villagerPortrait(lookKey(look))
}

function regionAnchor(region: Atlas['regions'][number]): Point {
  if (region.label_anchor) return region.label_anchor
  const sum = region.cells.reduce(([sx, sy], [x, y]) => [sx + x, sy + y], [0, 0])
  return [(sum[0] / region.cells.length + 0.5) * region.cell_size,
    (sum[1] / region.cells.length + 0.5) * region.cell_size]
}

/** WebGL paints the campus and students. The SVG shares its camera and holds only labels and hit areas. */
export class TownMap {
  readonly svg = el('svg', { class: 'campus-scene', 'aria-label': '校园地图' })
  readonly ready: Promise<void>
  onVillagerClick: ((id: string) => void) | null = null

  private hd?: HdScene
  private readonly camera: MapCamera
  private readonly rooms = new RoomCovers((p) => this.spaceAt(p))
  private readonly peek = new RoomPeek(() => this.refresh())
  private readonly bubbles = new ThoughtBubbles()
  private readonly labels = el('g', { class: 'campus-locale-labels' })
  private readonly people = el('g', { class: 'campus-students' })
  private readonly outdoorLabels = new Map<SVGTextElement, Point>()
  private readonly studentMarks = new Map<string, SVGGElement>()
  private readonly props: PropPlacement[]
  private readonly abort = new AbortController()
  private pointer: Point | null = null
  private entries: ReadonlyArray<ResidentEntry> = []
  private selected: string | null = null
  private watched: string | null = null
  private stopped?: () => void
  private lastDraw = 0
  private scenery: [number, CampusWeather] = [570, 'clear']
  private activities: readonly CampusActivity[] = []
  private preset: CameraPreset = 'center'
  private city?: CityLayout
  private insets: Insets = { top: 0, right: 0, bottom: 0, left: 0 }
  private readonly heart: Point

  constructor(private doc: MapDocument, private container: HTMLElement) {
    const { width, height } = doc.layout.canvas
    const plaza = doc.layout.regions.find((region) => region.id === 'outdoor_plaza_01')
    this.heart = plaza ? regionAnchor(plaza) : [width / 2, height / 2]
    this.props = campusProps(doc)
    for (const region of doc.layout.regions) {
      if (!region.name || !region.cells.length) continue
      const label = el('text', { 'data-locale': region.id }, region.name)
      this.labels.append(label)
      this.outdoorLabels.set(label, regionAnchor(region))
    }
    for (const space of doc.layout.spaces) {
      if (space.id === OUTDOOR_SPACE) continue
      this.labels.append(el('text', { 'data-room': space.id }, space.name))
    }
    this.svg.append(this.labels, this.people, this.bubbles.layer)
    container.append(this.svg)
    this.camera = new MapCamera(
      this.svg, container, [0, 0, width, height],
      () => this.onViewChange(),
      (id) => this.onVillagerClick?.(id),
      undefined, undefined,
      (point) => this.peek.pin(this.houseAt(this.camera.project(point)) ?? null),
      undefined,
      (dy) => this.hd?.setPitch(this.hd.pitch + dy * 0.2)
    )
    this.camera.onDragPan = () => this.stopWatching(true)
    const signal = this.abort.signal
    container.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'touch') return
      this.pointer = [event.clientX, event.clientY]
      this.checkPeek(Boolean(event.buttons))
    }, { signal })
    container.addEventListener('pointerleave', () => {
      this.pointer = null
      this.peek.point(null)
    }, { signal })
    this.ready = this.load()
  }

  private async load() {
    const { HdScene } = await import('./hd2d/scene')
    if (this.abort.signal.aborted) return
    const atlas = this.doc.layout
    const city = this.city = this.doc.id === 'jinghu-campus' ? campusCity(atlas) : undefined
    const hd = this.hd = new HdScene(atlas, groundOf(atlas, village, undefined, city), this.container, this.svg, true)
    this.rooms.attach(this.svg, hd.houses)
    hd.onRoomsClosed = (ids) => {
      if (this.rooms.closed(ids)) this.refresh()
    }
    hd.onTilt = () => this.syncAngles()
    hd.onVillagersMoved = () => this.positionStudents()
    hd.beforeDraw = (now) => {
      this.bubbles.tickBubbles()
      const elapsed = Math.min(100, now - this.lastDraw)
      this.lastDraw = now
      const id = this.watched
      const pos = id && this.getDrawnPos(id)
      return !!id && !!pos && this.camera.follow(...pos, elapsed, 'lock', {
        rise: VILLAGER_HEIGHT / 2, velocity: hd.villagerVelocity(id),
      })
    }
    this.setScenery(...this.scenery)
    hd.setActivities(this.activities)
    this.cameraPreset(this.preset)
    hd.setFocusInsets(this.insets.top, this.insets.bottom)
    this.syncAngles()
    this.svg.classList.add('hd2d')
  }

  private syncAngles() {
    const hd = this.hd
    if (!hd) return
    this.camera.setYaw(hd.yaw)
    this.camera.setVerticalScale(hd.verticalScale)
    for (const [label, anchor] of this.outdoorLabels) {
      const [x, y] = this.camera.project(anchor)
      label.setAttribute('x', String(x))
      label.setAttribute('y', String(y))
      standUpright(label, 1 / hd.verticalScale)
    }
    this.rooms.reset()
    this.refresh()
  }

  private onViewChange() {
    if (!this.hd || !this.camera) return
    const units = this.camera.getViewBox()[2] / Math.max(1, this.container.clientWidth)
    const labelSize = Math.min(54, 12 * units)
    this.labels.style.fontSize = `${labelSize}px`
    this.people.style.fontSize = `${Math.min(46, 12 * units)}px`
    this.checkPeek(true)
    this.positionStudents()
  }

  private spaceAt([x, y]: Point) {
    return this.hd?.houses.find((h) =>
      x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h
    )?.id ?? OUTDOOR_SPACE
  }

  private checkPeek(moving: boolean) {
    if (!this.pointer || !this.hd) return
    const ground = this.camera.groundAt(...this.pointer)
    this.peek.point(this.houseAt(this.camera.project(ground)) ?? null, moving)
  }

  private poseVerb(member: ResidentEntry['member'], locale: string) {
    // Furniture may already be reserved while a guest is on the way.
    // Only the actual action verb signals the start of a shared practice.
    if (member.verb === '听讲座') return '上课'
    if (member.verb === '跑团慢跑') return '跑步锻炼'
    if (member.verb !== '参加活动') return member.verb
    // 道具动作会强制面向镜头。歌会观众按实际朝向看舞台。
    if (member.faceToward) return undefined
    const active = this.activities.find(a => a.locale === locale && a.phase === 'live')
    if (active?.kind === 'drink' && active.remaining !== 0) return '喝饮品'
    if (active?.kind === 'exhibition') return '观察'
    return undefined
  }

  private refresh(fresh = false, snap = false) {
    const hd = this.hd
    if (!hd) return
    const focus = this.entries.find((e) => e.member.id === this.selected)?.member.at
    if (this.rooms.update([focus], [this.peek.peeked, this.peek.pinned])) {
      this.rooms.apply(hd, this.camera.project)
      hd.setProps(this.props.map((p) => ({ ...p, visible: !this.rooms.covered([p.x, p.y]) })))
    }
    hd.setVillagers(this.entries.map(({ member, locale }) => ({
      id: member.id, look: lookKey(member.appearance.look), x: member.at[0], y: member.at[1],
      seatPropId: member.seatPropId ?? undefined, visible: !this.rooms.covered(member.at),
      useNearbyProp: member.seatPropId === undefined,
      faceToward: member.faceToward, snap,
      cue: { indoors: this.spaceAt(member.at) !== OUTDOOR_SPACE, verb: this.poseVerb(member, locale) },
    })), fresh)
  }

  private positionStudents() {
    const hd = this.hd
    if (!hd) return
    const scaleY = hd.verticalScale
    const [vx, vy, vw, vh] = this.camera.getViewBox()
    const view = { x: vx, y: vy * scaleY, width: vw, height: vh * scaleY }
    // All collision bounds use the same upright units as the glyphs. Allow for the fixed CSS
    // text stroke and a pixel gap even when the camera is zoomed out.
    const pad = 3 * vw / Math.max(1, this.container.clientWidth)
    const blocked: Rect[] = []
    const visible = []
    for (const { member } of this.entries) {
      const id = member.id
      const mark = this.studentMarks.get(id)
      if (!mark) continue
      const covered = this.rooms.covered(member.at)
      mark.style.display = covered ? 'none' : ''
      if (covered) {
        this.bubbles.dropBubble(id)
        continue
      }
      const drawn = this.getDrawnPos(id)
      if (!drawn) continue
      const [x, y] = this.camera.project(drawn)
      const extra = Math.max(OY * PIXEL * VILLAGER_SCALE, hd.villagerCrown(id))
      const height = VILLAGER_HEIGHT + extra
      const feet = y * scaleY
      const half = member.verb.includes('睡') ? VILLAGER_HEIGHT / 2 : VILLAGER_HALF + PIXEL
      const body = { x: x - half, y: feet - height, width: 2 * half, height }
      blocked.push(body)
      mark.setAttribute('transform', `translate(${x} ${y}) scale(1 ${1 / scaleY})`)
      mark.classList.toggle('is-selected', id === this.selected)
      this.bubbles.syncThoughtBubble(member, x, y - height / scaleY, overlaps(body, view))
      visible.push({ id, x, y, feet, extra, mark, body, text: mark.lastElementChild as SVGTextElement })
    }
    this.bubbles.layout()
    visible.sort((a, b) => Number(a.id === this.selected) - Number(b.id === this.selected) ||
      a.y - b.y || a.id.localeCompare(b.id))
    // getBBox measures the local glyphs, independent of the previous label translation.
    const labels = visible.map(student => ({ ...student, glyph: student.text.getBBox() }))
    let next: SVGGElement | null = null
    for (const { mark, x, feet, extra, text, glyph, body } of labels.reverse()) {
      const preferred = {
        x: x + glyph.x - pad, y: feet + glyph.y - extra - pad,
        width: glyph.width + 2 * pad, height: glyph.height + 2 * pad,
      }
      const box = placeName(preferred, blocked, overlaps(body, view) ? view : undefined)
      blocked.push(box)
      text.setAttribute('transform', `translate(${box.x - preferred.x} ${box.y - preferred.y - extra})`)
      if (mark.nextElementSibling !== next) this.people.insertBefore(mark, next)
      next = mark
    }
  }

  update(entries: ReadonlyArray<ResidentEntry>, snap = false) {
    this.entries = entries
    const ids = new Set(entries.map(({ member }) => member.id))
    for (const [id, mark] of this.studentMarks) {
      if (ids.has(id)) continue
      mark.remove()
      this.studentMarks.delete(id)
      this.bubbles.dropBubble(id)
      if (this.watched === id) this.stopWatching(true)
    }
    for (const { member } of entries) {
      if (!member.thought) this.bubbles.dropBubble(member.id)
      let mark = this.studentMarks.get(member.id)
      if (!mark) {
        mark = el('g', { 'data-vid': member.id })
        mark.append(el('rect', { fill: 'transparent', x: -47, y: -VILLAGER_HEIGHT, width: 94, height: VILLAGER_HEIGHT }),
          el('text', { y: -VILLAGER_HEIGHT - 10 }))
        this.studentMarks.set(member.id, mark)
        this.people.append(mark)
      }
      const label = mark.lastElementChild!
      if (label.textContent !== member.name) label.textContent = member.name
    }
    this.refresh(true, snap)
  }

  getDrawnPos(id: string): Point | undefined {
    const point = this.entries.find(({ member }) => member.id === id)?.member.at
    if (!point) return
    const offset = this.hd?.villagerLag(id)
    return offset ? [point[0] + offset[0], point[1] + offset[1]] : point
  }

  setScenery(minutes: number, weather: CampusWeather) {
    this.scenery = [minutes, weather]
    this.hd?.setScenery(minutes, weather === 'cloudy' ? 'overcast' : weather)
  }

  setActivities(activities: readonly CampusActivity[] = []) {
    this.activities = activities
    this.hd?.setActivities(activities)
  }

  focusActivity(activity: CampusActivity) {
    if (!this.hd) {
      void this.ready.then(() => { if (this.hd) this.focusActivity(activity) })
      return
    }
    this.stopWatching(true)
    if (activity.kind === 'concert' || activity.kind === 'running-club') {
      this.peek.pin(null)
      this.hd.setAngles(41, 0, true)
      const [x, y] = activity.kind === 'concert' ? CONCERT_STAGE : meetingSigns['running-club']
      // 竖屏优先保留舞台和听众，横屏可同时看到跑道入口。
      const half = this.container.clientWidth < this.container.clientHeight ? 370 : 555
      this.camera.frameArea({ x: x - half, y: y - 520, width: half * 2, height: 990 })
      return
    }
    const house = this.hd.houses.find(h => h.id === activity.locale)
    if (!house) return
    this.hd.setAngles(45, 0, true)
    this.peek.pin(house.id)
    this.camera.frameArea({ x: house.x - 75, y: house.y - 230, width: house.w + 150, height: house.h + 420 })
  }

  setSelected(id: string | null) {
    this.selected = id
    this.bubbles.setSelected(id)
    this.hd?.setPickedVillager(id, null)
    this.hd?.setFocusSubject(id)
    this.refresh()
  }

  watch(id: string | null, onStop?: () => void) {
    this.stopWatching(false)
    if (!id) return
    const pos = this.getDrawnPos(id)
    if (!pos) return
    this.watched = id
    this.stopped = onStop
    this.camera.frameArea({ x: pos[0] - 710, y: pos[1] - 460, width: 1420, height: 850 })
    this.hd?.requestDraw()
  }

  private stopWatching(notify: boolean) {
    const stopped = this.stopped
    this.watched = null
    this.stopped = undefined
    if (notify) stopped?.()
  }

  setViewInsets(insets: Insets) {
    this.insets = insets
    this.camera.setInsets(insets)
    this.hd?.setFocusInsets(insets.top, insets.bottom)
  }

  /** Frame a block without changing the selected student or invoking any movement command. */
  focusDistrict(id: DistrictId) {
    const plot = this.city?.districts.find(item => item.id === id)
    if (!plot || !this.hd) return
    this.stopWatching(true)
    this.peek.pin(null)
    const shots: Record<DistrictId, [number, number, number]> = {
      plaza: [39, 13, 380], market: [36, 10, 245], park: [47, 13, 140],
      courts: [52, -11, 80], offices: [36, 16, 1550], homes: [41, 12, 520],
    }
    const [pitch, yaw, height] = shots[id]
    this.hd.setAngles(pitch, yaw, true)
    // Project the roofline into the ground plane to leave headroom for the skyline.
    const extra = height / Math.tan(pitch * Math.PI / 180)
    const side = id === 'offices' ? 140 : 95
    this.camera.frameArea({
      x: plot.x - plot.width / 2 - side - extra * Math.sin(yaw * Math.PI / 180) / 2,
      y: plot.z - plot.depth / 2 - extra * (1 + Math.cos(yaw * Math.PI / 180)) / 2 - side,
      width: plot.width + side * 2, height: plot.depth + extra + side * 2,
    })
  }

  cameraPreset(preset: CameraPreset) {
    this.stopWatching(true)
    this.peek.pin(null)
    this.preset = preset
    const { width, height } = this.doc.layout.canvas
    if (preset === 'street') {
      this.hd?.setAngles(DEFAULT_PITCH, 0)
      this.camera.frameArea({ x: this.heart[0] - 1250, y: this.heart[1] - 1020, width: 2500, height: 1870 })
    } else if (preset === 'city') {
      this.hd?.setAngles(40, -12)
      // The northern tower's spire projects well above the edge of its block.
      this.camera.frameArea({ x: -1260, y: -2300, width: width + 2520, height: height + 3560 })
    } else {
      this.hd?.setAngles(preset === 'overhead' ? PITCH_MAX : 42, 0)
      const edge = preset === 'center' ? 372 : 72
      this.camera.frameArea({ x: -edge, y: -edge - 65, width: width + edge * 2, height: height + edge * 2 + 65 })
    }
  }

  dispose() {
    this.abort.abort()
    this.peek.stop()
    this.camera.dispose()
    this.hd?.dispose()
    this.svg.remove()
  }

  private houseAt([vx, vy]: [number, number]): string | undefined {
    const hd = this.hd
    if (!hd) return
    let best: { id: string; front: number } | undefined
    for (const house of hd.houses) {
      const centre: [number, number] = [house.x + house.w / 2, house.y + house.h / 2]
      const held = house.id === this.peek.peeked || house.id === this.peek.pinned
      const open = !held && !this.rooms.covered(centre)
      const foot = (
        [
          [house.x, house.y],
          [house.x + house.w, house.y],
          [house.x + house.w, house.y + house.h],
          [house.x, house.y + house.h],
        ] as [number, number][]
      ).map(this.camera.project)
      // 立起来的高度：盖着屋顶时到屋脊，掀开后只有墙（和 RoomCovers 摆房间名的算法一样）
      const rise = open
        ? house.y - hd.roomTop(house)
        : house.y + (house.alongX ? house.h / 2 : 0) - hd.roofTop(house)
      const lift = (points: [number, number][], by: number) =>
        hull([...points, ...points.map(([x, y]) => [x, y - by] as [number, number])])
      // 灯塔是矮石台加一根细高的塔，分开算：塔两边的空当不算点在灯塔上
      const tower = open ? undefined : house.tower
      const column = (r: number) =>
        (
          [
            [-r, -r],
            [r, -r],
            [r, r],
            [-r, r],
          ] as [number, number][]
        ).map(([dx, dy]) => this.camera.project([centre[0] + dx, centre[1] + dy]))
      const outlines = tower
        ? [
            lift(foot, hd.rise(tower.parapet)),
            lift(column(tower.reach), centre[1] - hd.roofTop(house)),
          ]
        : [lift(foot, rise)]
      if (!outlines.some((o) => inside(o, [vx, vy]))) continue
      const front = Math.max(...foot.map((p) => p[1]))
      if (!best || front > best.front) best = { id: house.id, front }
    }
    return best?.id
  }

}

/** 凸包（单调链）：点不多，算房子立起来以后在画面上占的轮廓 */
function hull(points: [number, number][]): [number, number][] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const half = (list: [number, number][]) => {
    const out: [number, number][] = []
    for (const p of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop()
      out.push(p)
    }
    return out.slice(0, -1)
  }
  return [...half(sorted), ...half([...sorted].reverse())]
}

/** 点在凸多边形里（边上也算） */
function inside(polygon: [number, number][], [x, y]: [number, number]): boolean {
  let sign = 0
  for (let i = 0; i < polygon.length; i++) {
    const [ax, ay] = polygon[i],
      [bx, by] = polygon[(i + 1) % polygon.length]
    const side = Math.sign((bx - ax) * (y - ay) - (by - ay) * (x - ax))
    if (!side) continue
    if (!sign) sign = side
    else if (side !== sign) return false
  }
  return true
}

export function createTownMap(document: MapDocument, container: HTMLElement): TownMap {
  return new TownMap(document, container)
}
