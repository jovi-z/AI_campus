import * as THREE from 'three'
import { weekday, type CampusActivity } from 'town-shared/activities'

type Brush = CanvasRenderingContext2D

/** 在实体牌面上绘图。播放录像时文字会变，贴图始终复用。 */
export function sign(host: THREE.Group, x: number, y: number, z: number, width: number, height: number,
  paint: (ctx: Brush, activity: CampusActivity) => void) {
  const canvas = document.createElement('canvas')
  canvas.width = width * 2
  canvas.height = height * 2
  const ctx = canvas.getContext('2d')!
  ctx.scale(2, 2)
  const map = new THREE.CanvasTexture(canvas)
  map.colorSpace = THREE.SRGBColorSpace
  map.magFilter = THREE.NearestFilter
  const face = new THREE.Mesh(new THREE.PlaneGeometry(width, height), new THREE.MeshBasicMaterial({ map }))
  face.position.set(x, y, z)
  host.add(face)
  return (activity: CampusActivity) => {
    paint(ctx, activity)
    map.needsUpdate = true
  }
}

function caption(c: Brush, text: string, x: number, y: number, size: number, ink: string, width: number) {
  c.fillStyle = ink
  c.font = 'bold ' + size + 'px "PingFang SC", "Microsoft YaHei", sans-serif'
  c.textAlign = 'center'
  c.textBaseline = 'middle'
  c.fillText(text, x, y, width)
}

const cream = '#fff1c6'
const melon = '#ffb274'
const jade = '#a5f4db'

export function marquee(c: Brush, a: CampusActivity) {
  const live = a.phase === 'live'
  c.fillStyle = a.phase === 'cancelled' ? '#7a3035' : live ? '#322c67' : a.phase === 'announced' ? '#286a70' : '#384253'
  c.fillRect(0, 0, 432, 156)
  // 远山、繁星和屏幕两侧的音柱。
  for (let i = 0; i < 72; i++) {
    c.fillStyle = live ? '#7c4f96' : '#516075'
    c.fillRect(i * 6, 116 + Math.round(Math.sin(i * 0.24) * 3) * 4, 6, 60)
    c.fillStyle = live ? '#317988' : '#697c82'
    c.fillRect(i * 6, 132 + Math.round(Math.cos(i * 0.34) * 3) * 4, 6, 48)
    if (i % 5 === 1) {
      c.fillStyle = cream
      c.fillRect(i * 6, 7 + (i * 13) % 30, 3, 3)
    }
  }
  for (let i = 0; i < 6; i++) {
    c.fillStyle = i % 2 ? melon : jade
    for (let j = 0; j < [3, 6, 9, 4, 7, 2][i]; j++) {
      c.fillRect(10 + 10 * i, 104 - j * 8, 6, 6)
      c.fillRect(416 - 10 * i, 104 - j * 8, 6, 6)
    }
  }
  caption(c, a.title, 216, 66, 43, cream, 284)
  const teaser = weekday(a.day) + ' ' + Math.floor(a.startTick / 6) + ':' + String(a.startTick % 6 * 10).padStart(2, '0') + ' 开唱'
  const state = { announced: teaser, setup: '舞台搭建中', live: 'JINGHU   •   LIVE', closed: '演出结束', cancelled: '因天气取消' }
  caption(c, state[a.phase], 216, 108, live ? 20 : 25, live ? jade : melon, 240)
}

export function menu(c: Brush, a: CampusActivity) {
  const sold = a.remaining === 0
  c.fillStyle = '#214e42'
  c.fillRect(0, 0, 162, 116)
  c.fillStyle = melon
  for (let i = 0; i < 13; i++) c.fillRect(7 + i * 12, 54, 6, 2)
  caption(c, a.title, 81, 30, 22, cream, 150)
  const state = sold ? '今日售罄' : a.phase === 'closed' ? '今日停售' : a.phase === 'live' ? '限时供应' : '新品预告'
  caption(c, state, 81, 84, 25, sold ? '#ff977f' : melon, 148)
}

/** 社团与讲座共用活动立牌，开放时翻到现场面。 */
export function meeting(c: Brush, a: CampusActivity) {
  const live = a.phase === 'live'
  const running = a.kind === 'running-club'
  const lecture = a.kind === 'lecture'
  c.fillStyle = running ? '#8e4337' : lecture ? '#284d6a' : '#376050'
  c.fillRect(0, 0, 168, 108)
  c.fillStyle = live ? melon : jade
  c.fillRect(8, 8, 152, 5)
  c.fillRect(8, 95, 152, 5)
  const title = lecture ? '一扇窗的四季' : running ? '校园跑团' : '周末读书会'
  caption(c, title, 84, 39, 23, cream, 152)
  const status = live ? lecture ? '讲座进行中' : running ? '队伍出发' : '窗边共读' :
    weekday(a.day) + ' ' + Math.floor(a.startTick / 6) + ':00'
  caption(c, status, 84, 73, 20, live ? melon : jade, 148)
}

/** 摄影展里的湖畔小景，从日出到黄昏。 */
export function photograph(index: number) {
  return (c: Brush) => {
    const [sky, hills, trees, water] = [
      ['#ffd995', '#d78d69', '#704953', '#eaab72'],
      ['#a3e4e7', '#61a9ad', '#1e6468', '#64c4c5'],
      ['#efabb4', '#a66e99', '#494775', '#a089bf'],
    ][index]
    c.fillStyle = sky
    c.fillRect(0, 0, 132, 90)
    c.fillStyle = cream
    const sun = 90 - index * 31
    c.fillRect(sun - 9, 12, 18, 24)
    c.fillRect(sun - 12, 15, 24, 18)
    for (let i = 0; i < 44; i++) {
      c.fillStyle = hills
      c.fillRect(i * 3, 39 + 3 * Math.round(Math.sin(i * 0.28 + index) * 3), 3, 48)
      c.fillStyle = trees
      c.fillRect(i * 3, 51 - 3 * ((i * i + index) % 5), 3, 24)
    }
    // 湖面、岸边的建筑和粼粼倒影。
    c.fillStyle = water
    c.fillRect(0, 57, 132, 33)
    c.fillStyle = trees
    if (index === 0) {
      c.fillRect(12, 33, 36, 24)
      c.fillRect(9, 30, 42, 6)
      c.fillRect(15, 27, 30, 6)
      c.fillRect(21, 24, 18, 6)
    } else if (index === 1) {
      c.fillRect(87, 21, 21, 36)
      for (let i = 0; i < 5; i++) c.fillRect(96 - i * 3, 6 + i * 3, 3 + i * 6, 3)
      c.fillStyle = cream
      c.fillRect(93, 24, 9, 9)
    } else {
      c.fillRect(75, 69, 33, 3)
      c.fillRect(78, 72, 27, 3)
      c.fillStyle = cream
      for (let i = 0; i < 6; i++) c.fillRect(93 - i * 3, 30 + i * 6, 3 + i * 3, 6)
    }
    c.fillStyle = cream
    for (let i = 0; i < 4; i++) {
      if (index === 0) c.fillRect(17 + i * 7, 39, 3, 9)
      c.fillRect(sun - 9 + i % 2 * 6, 63 + i * 6, 15 - i * 3, 3)
    }
  }
}

export function gallery(c: Brush, a: CampusActivity) {
  photograph(2)(c)
  c.fillStyle = '#293749'
  c.fillRect(0, 90, 132, 60)
  caption(c, '校园摄影展', 66, 108, 21, cream, 124)
  caption(c, a.phase === 'live' ? '展出中' : a.phase === 'closed' ? '已闭展' : '即将展出', 66, 134, 17, jade, 110)
}
