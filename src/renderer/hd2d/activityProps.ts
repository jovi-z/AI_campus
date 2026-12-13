import * as THREE from 'three'
import { activityKinds, CONCERT_STAGE, meetingSigns, type CampusActivity } from 'town-shared/activities'
import { gallery, marquee, meeting, menu, photograph, sign } from './activityArt'
import type { LightMap, LightSource } from './lightmap'
import { Kit } from './propKit'
import { kitMeshes } from './propModels'
import { FRAME_H, FRAME_W, standingFrame } from './villagerSprite'

const coal = '#292739'
const metal = '#8693a1'
const brass = '#ecb268'
const oak = '#945638'
const cream = '#fbe1ad'
const blue = '#59d3f4'
const pink = '#ff7290'
const [stageX, stageZ] = CONCERT_STAGE

function group(parent: THREE.Group, x: number, z: number) {
  const g = new THREE.Group()
  parent.add(g)
  g.position.set(x, 0, z)
  return g
}

function deck(k: Kit) {
  k.box(-288, 288, -108, 96, 0, 30, { all: coal, south: u => u % 8 ? '#523748' : '#89615c' })
  k.box(-294, 294, -108, 102, 30, 39, {
    all: brass, top: (u, v) => v % 4 === 0 ? '#954e42' : (u + v * 6) % 31 === 0 ? oak : '#c87d58',
  })
  for (let i = 0; i < 3; i++)
    k.box(-78, 78, 102 + i * 18, 120 + i * 18, 0, 30 - 10 * i, { all: coal, top: '#e29d6a' })
}

function rig(k: Kit) {
  for (const side of [-1, 1]) {
    const post = 270 * side
    for (const x of [post - 12, post + 12]) k.box(x - 4, x + 4, -90, -78, 39, 273, metal)
    for (let h = 54; h <= 260; h += 33) k.box(post - 16, post + 16, -90, -78, h, h + 6, coal)
    // 双单元音箱，铜色盆架。
    const x = 240 * side
    k.box(x - 42, x + 42, -6, 60, 39, 174, { all: '#49465b',
      south: (u, v, w, h) => {
        const r = Math.hypot((u + 0.5 - w / 2) * 6, (v + 0.5 - h * 0.5) * 9.3 - (v < h / 2 ? -34 : 30))
        return r < 10 ? metal : r < 21 ? '#34334d' : r < 28 ? brass : coal
      },
    })
    k.box(x - 18, x + 18, 15, 39, 174, 186, coal)
  }
  k.box(-288, 288, -96, -78, 271, 282, coal)
  // 屏幕顶部的灯串。
  for (let i = 0; i <= 88; i++) {
    const x = (i - 44) * 6
    k.box(x - 3, x + 3, -78, -72, cable(i), cable(i) + 5, coal)
  }
}

const cable = (i: number) => 270 - Math.round(20 * Math.abs(Math.sin(Math.PI * i / 44)))

function instruments(k: Kit) {
  // 话筒架偏一点，给歌手的脸让开位置。
  k.prism(18, 61, 14, 39, 45, coal, metal)
  k.box(15, 21, 58, 64, 45, 106, coal)
  k.box(4, 21, 55, 64, 103, 111, metal)
  k.box(-2, 10, 54, 66, 101, 114, coal)
  // 电子琴、鼓和镲。
  for (const x of [-156, -84]) k.box(x - 4, x + 4, -4, 15, 39, 92, coal)
  k.box(-180, -60, -9, 29, 87, 100, {
    all: coal, top: (u, v) => v < 2 || (u % 2 === 1 && v < 5) ? coal : '#fff6db',
  })
  for (const x of [90, 156]) {
    k.prism(x, -17, 4, 39, 120, metal, metal)
    k.prism(x, -17, 29, 120, 129, brass, cream, 9)
    k.prism(x, 24, 24, 39, 81, '#a34357', cream, 27)
    k.prism(x, 24, 28, 81, 88, metal, cream)
  }
}

function cases(k: Kit) {
  for (const x of [-96, 69, 152]) {
    k.box(x - 36, x + 36, 0, 46, 39, 90, {
      all: coal, south: (u, v, w) => !u || u === w - 1 || v === 1 ? metal : coal,
    })
    k.box(x - 10, x + 10, 46, 51, 60, 67, brass)
  }
}

function easel(k: Kit, width: number, height: number) {
  for (const x of [12 - width / 2, width / 2 - 12]) {
    k.box(x - 6, x + 6, -6, 6, 0, 45, oak)
    k.box(x - 9, x + 9, -24, 24, 0, 7, oak)
  }
  k.box(-width / 2 - 7, width / 2 + 7, -6, 6, 25, height + 39, oak)
  k.box(-width / 2 - 3, width / 2 + 3, 6, 9, 29, height + 35, cream)
}

function counter(k: Kit) {
  k.box(-75, 75, -31, 31, 0, 60, { all: oak, south: u => u % 4 ? '#7ca58a' : '#567f6c' })
  k.box(-81, 81, -34, 34, 60, 69, cream)
  for (const x of [-45, 0, 45]) {
    k.prism(x, 0, 11, 69, 91, '#ffe6ad', cream, 14)
    k.prism(x, 0, 14, 91, 101, '#b6693d', brass, 15)
    k.prism(x, 0, 17, 101, 107, '#fdf3d8', '#fff8df')
    k.prism(x + 5, 0, 3, 107, 126, '#599783', '#599783')
  }
}

type Display = (a?: CampusActivity) => void
type Kind = CampusActivity['kind']

/** 按场地首次出现时搭建。切换阶段、拖动录像或进入下一周时只改显隐和牌面，
 *  模型一直挂在室内或室外组下，销毁时由场景一起释放。 */
export class ActivityProps {
  private readonly top = new THREE.MeshLambertMaterial({ vertexColors: true })
  private readonly side = new THREE.MeshLambertMaterial({ vertexColors: true })
  private readonly sets = new Map<Kind, { key?: string; display: Display }>()
  readonly lights: LightSource[] = [pink, '#ffd278', blue].map((color, i) => ({
    kind: 'lamp', x: stageX + (i - 1) * 212, y: stageZ + 40, reach: 315,
    color: new THREE.Color(color).multiplyScalar(1.6), enabled: false, on: 0,
  }))
  private animate?: (t: number) => void

  constructor(
    private outdoor: THREE.Group,
    private rooms: ReadonlyMap<string, THREE.Group>,
    private lightmap: LightMap,
    private glowMap: THREE.Texture,
  ) {
    lightmap.shade(this.top, 'ground')
    lightmap.shade(this.side, 'wall')
  }

  update(activities: readonly CampusActivity[]) {
    let changed = false
    for (const kind of activityKinds) {
      const a = activities.find(item => item.kind === kind)
      let set = this.sets.get(kind)
      if (!set) {
        if (!a) continue
        set = { display: kind === 'concert' ? this.stage() :
          kind === 'drink' || kind === 'exhibition' ? this.venue(a) : this.notice(kind) }
        this.sets.set(kind, set)
      }
      const key = a && [a.title, a.phase, a.remaining === 0].join('/')
      if (set.key === key) continue
      set.key = key
      set.display(a)
      changed = true
    }
    return changed
  }

  step(t: number) { this.animate?.(t) }

  private model(host: THREE.Group, build: (k: Kit) => void, x = 0, z = 0) {
    const g = group(host, x, z)
    const k = new Kit()
    build(k)
    kitMeshes(k, g, this.top, this.side,
      color => new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(2.2) }))
    return g
  }

  private stage(): Display {
    const root = group(this.outdoor, stageX, stageZ)
    const floor = this.model(root, deck)
    const tower = this.model(root, rig)
    const crates = this.model(root, cases)
    const banner = this.model(root, k => {
      k.box(-225, 225, -102, -78, 48, 222, coal)
      for (const x of [-172, 172]) k.box(x - 9, x + 9, -99, -81, 0, 48, metal)
    })
    const repaint = sign(banner, 0, 135, -76, 432, 156, marquee)
    const show = this.model(root, k => {
      for (let i = 0; i <= 88; i += 4) {
        const x = (i - 44) * 6
        k.glow(x - 6, x + 6, -78, -66, cable(i) - 12, cable(i) + 2, '#ffe399')
      }
      for (const side of [-1, 1]) {
        const color = side === 1 ? blue : pink
        const x = 240 * side
        k.glow(x - 14, x + 14, 22, 40, 186, 198, color)
        k.glow(x - 45, x + 45, 102, 106, 17, 25, color)
      }
      instruments(k)
    })
    // 歌手属于活动布景，不进入学生名册和点击区。
    const map = new THREE.CanvasTexture(standingFrame({
      hair: 'ponytail', outfit: 'dress', h: '#46334b', e: '#ad603f',
      t: '#dc5360', q: '#444675', a: '#f9c959', c: cream, x: cream,
    }))
    map.colorSpace = THREE.SRGBColorSpace
    map.magFilter = THREE.NearestFilter
    const singer = new THREE.Sprite(new THREE.SpriteMaterial({ map, alphaTest: 0.5, transparent: false }))
    singer.center.set(0.5, 0)
    singer.scale.set(FRAME_W * 4, FRAME_H * 4, 1)
    singer.position.set(0, 40, 40)
    show.add(singer)
    const spots = [pink, blue].map((color, i) => {
      const glow = new THREE.Sprite(new THREE.SpriteMaterial({
        map: this.glowMap, color, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.6,
      }))
      glow.scale.set(192, 192, 1)
      glow.position.set(i ? 240 : -240, 193, 50)
      show.add(glow)
      return glow
    })
    const move = (t: number) => {
      singer.material.rotation = Math.sin(t * 4) * 0.04
      spots.forEach((spot, i) => { spot.material.opacity = 0.55 + 0.24 * Math.sin(t * 3 + i * Math.PI) })
    }
    return a => {
      const live = a?.phase === 'live'
      const built = live || a?.phase === 'setup'
      root.visible = !!a
      floor.visible = built || a?.phase === 'closed'
      crates.visible = floor.visible && !live
      tower.visible = built
      show.visible = live
      banner.visible = a?.phase !== 'closed'
      banner.scale.setScalar(built ? 1 : 0.66)
      banner.position.z = built ? 0 : 60
      if (a) repaint(a)
      this.animate = live ? move : undefined
      this.lightmap.setEnabled(this.lights, live)
    }
  }

  private notice(kind: keyof typeof meetingSigns): Display {
    const [x, z] = meetingSigns[kind]
    const board = this.model(this.outdoor, k => easel(k, 168, 108), x, z)
    const repaint = sign(board, 0, 86, 10, 168, 108, meeting)
    return activity => {
      board.visible = activity?.phase === 'announced' || activity?.phase === 'live'
      if (activity && board.visible) repaint(activity)
    }
  }

  private venue(a: CampusActivity): Display {
    const cafe = a.kind === 'drink'
    // 门口偏西，避开花坛和路灯。室内样品台接在收银台和隔墙之间。
    const [w, h, x, z] = cafe ? [162, 116, 3834, 3150] : [132, 150, 3756, 1032]
    const board = this.model(this.outdoor, k => easel(k, w, h), x, z)
    const repaint = sign(board, 0, 32 + h / 2, 10, w, h, cafe ? menu : gallery)
    const room = this.rooms.get(a.locale)
    const display = room && group(room, 0, 0)
    if (display && cafe) this.model(display, counter, 0, -47).scale.setScalar(0.76)
    if (display && !cafe) {
      // 在入口和借阅台之间留出通道。
      const stands = [[-104, -126], [195, -126], [-104, 48]]
      for (const [i, [x, z]] of stands.entries()) {
        const frame = this.model(display, k => easel(k, 132, 90), x, z)
        frame.scale.setScalar(0.9)
        sign(frame, 0, 77, 10, 132, 90, photograph(i))(a)
      }
    }
    return activity => {
      board.visible = !!activity
      if (activity) repaint(activity)
      if (display) display.visible = activity?.phase === 'live' && activity.remaining !== 0
    }
  }
}
