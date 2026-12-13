// Run from any directory with Node. The upstream checkout supplies authoring tools and
// furniture templates only. Both generated documents are static browser assets.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { walkingSlots } from '../src/campusRoutes.ts'
import {
  arc, band, blob, circle, contains, ellipse, minus, own, poly, rect, room,
  roomOf, smooth, still, townMap, union,
} from '../../my_ai_town/scripts/maps/townmap.mjs'
import { seal } from '../../my_ai_town/scripts/mapgen/document.mjs'

const source = JSON.parse(readFileSync(new URL('../../my_ai_town/data/maps/2d-town/map.json', import.meta.url), 'utf8'))
const catalogue = JSON.parse(readFileSync(new URL('../../my_ai_town/data/props/core/definitions.json', import.meta.url), 'utf8'))
const propNames = new Map(catalogue.map(p => [p.id + '@' + p.version, p.name]))
const roadId = 'outdoor_road_01'
const town = townMap({
  id: 'jinghu-campus',
  name: '镜湖大学',
  description: '从西苑的六间宿舍沿树荫步行，穿过思源喷泉，北至教学楼与图书馆，东至田径场，南至食堂、咖啡厅和镜湖。',
  width: 5400,
  height: 4000,
  roads: roadId,
  source,
  script: 'scripts/build-campus-map.mjs',
  entry: { locale: 'outdoor_plaza_01', station: 'arrival_station_plaza' },
})

// Leave a narrow natural shoreline around the grounds. The lake is cut from the
// island itself so it reflects its banks, the pavilion, and the lamps at night.
const shoreline = [
  [60, 750], [260, 300], [960, 130], [1750, 210], [2440, 90], [3040, 180],
  [3830, 90], [4640, 175], [5050, 390], [5250, 870], [5150, 1250], [5300, 1680],
  [5280, 2370], [5070, 2790], [5120, 3290], [4760, 3650], [4100, 3750],
  [3490, 3660], [2900, 3890], [2230, 3780], [1700, 3900], [1110, 3820],
  [550, 3680], [210, 3380], [290, 2710], [110, 2260], [180, 1750], [55, 1360], [60, 750],
]
const lake = blob(1032, 3072, 462, 236, 61, 0.13)
town.island(poly(smooth(shoreline)), still(lake), { coast: 1, bay: 6, warp: 9, erosion: 14, rim: 4 })
town.flock([1032, 3072], 210, 4)

const place = (type, summary, features) => ({ type, summary, features })
const arrival = (key, x, y) => ({
  station: 'arrival_station_' + key,
  node: 'arrival_' + key,
  arrival: [x, y],
  onRoad: 2,
})
const seat = (id, name, x, y) => ({ id, name, at: [x, y], definition: 'core:seat@2' })

// Register the smaller fountain first. The four promenade segments terminate on
// a ring around it, keeping the walking network clear of the stone basin.
const cx = 2760, cy = 1992, fountainRadius = 172
town.region('outdoor_fountain_01', '思源喷泉', 'fountain', circle(cx, cy, 105), {
  label: [cx, cy - 36],
  place: {
    ...place('校园地标', '中心广场正中的叠水喷泉，池边有低矮的石座。', ['叠水喷泉', '池畔石座']),
    ...arrival('fountain', cx, cy + 121),
    props: [seat('fountain_rim_seat', '喷泉石沿座位', cx - 75, cy + 66)],
  },
})
const court = poly([
  [2352, 1704], [3168, 1704], [3216, 1752], [3216, 2232],
  [3168, 2280], [2352, 2280], [2304, 2232], [2304, 1752],
])
town.region('outdoor_plaza_01', '中心广场', 'plaza', court, {
  label: [cx + 260, cy + 174],
  place: {
    ...place('校园广场', '四条林荫步道汇入石砌广场，长椅旁的公告栏贴着讲座和社团消息。', ['石板广场', '校园公告栏', '长椅']),
    ...arrival('plaza', cx - 280, cy),
    props: [
      { id: 'plaza_bulletin_board', name: '校园公告栏', definition: 'core:bulletin_board@1', at: [2412, 1812] },
      seat('plaza_west_bench', '广场西侧长椅', 2472, 2140),
      seat('plaza_east_bench', '广场东侧长椅', 3060, 2140),
      seat('plaza_north_bench', '广场北侧长椅', 3048, 1824),
    ],
  },
})

const fieldX = 4368, fieldY = 1992, trackX = 624, trackY = 360
const lap = arc(fieldX, fieldY, trackX, trackY, 180, 540, 80)
town.region('athletics_track', '', 'running_track', band(lap, 100))
town.region('outdoor_sports_field', '运动场', 'park', ellipse(fieldX, fieldY, trackX + 102, trackY + 108), {
  decor: 'lawn',
  label: [fieldX + 156, fieldY + 130],
  place: {
    ...place('运动场地', '红色椭圆跑道围着修剪过的球场，西侧入口通往广场，南沿设有休息长椅。', ['分道田径跑道', '绿茵球场', '休息长椅']),
    ...arrival('sports', fieldX - 420, fieldY),
    props: [
      seat('athletics_bench_west', '田径场西侧休息椅', fieldX - 192, fieldY + 417),
      seat('athletics_bench_east', '田径场东侧休息椅', fieldX + 192, fieldY + 417),
    ],
  },
})
town.region('outdoor_mirror_lake', '镜湖', 'park', minus(ellipse(1032, 3072, 667, 446), lake), {
  decor: 'lawn',
  label: [1080, 3348],
  place: {
    ...place('滨水绿地', '环湖小径经过临水凉亭，草坡、睡莲与花树倒映在湖面。', ['镜面湖水', '临水凉亭', '环湖步道']),
    ...arrival('lake', 1032, 3414),
    props: [seat('lake_promenade_bench', '镜湖南岸观景椅', 1140, 3378)],
  },
})

const dormColors = [
  ['#ad624b', '#945039', '#733d30'], ['#758874', '#607562', '#485b4a'],
  ['#647a8b', '#516677', '#3c4f5e'], ['#aa7952', '#8b603f', '#6d4933'],
  ['#a36860', '#8b544e', '#693f3b'], ['#647f74', '#526a60', '#3c514a'],
]
for (let index = 0; index < 6; index++) {
  const id = 'home_' + String(index + 1).padStart(2, '0')
  const name = '宿舍' + (101 + index)
  const template = roomOf(source, id)
  const { x, y, width, height } = template.bounds
  // Keep the original bed, water and belongings. A study desk faces the
  // opposite wall, leaving a clear aisle between the bed and the front door.
  const deskId = id + '_study_desk'
  const deskName = name + '书桌'
  template.props.push({
    id: deskId, locale: id, name: deskName, definition: 'core:reading_desk@1',
    mark: { id: deskId, name: deskName, x: x + width * 0.77, y: y + height * 0.29 },
  })
  town.building(id, name, 'home', [516 + (index % 2) * 635, 652 + Math.floor(index / 2) * 576, 445, 282], {
    room: template,
    look: { roof: dormColors[index], wall: index % 2 ? 'plaster' : 'brick', shape: 'gable' },
    place: { ...place('学生宿舍', '西苑的一间单人宿舍，书桌与床之间留出通向南门的过道。', ['单人床', '书桌', '饮用水']), residential: true },
  })
}

// Grid coordinates are room-local. Furniture footprints stay the same size after
// unfolding, so leave a door-aligned aisle between columns in each room.
function seatGrid(locale, prefix, definition, label, columns, rows) {
  return rows.flatMap((y, row) => columns.map((x, column) => {
    const n = row * columns.length + column + 1
    const id = prefix + '_' + n
    const name = label + ' ' + n
    return { id, locale, definition, name, mark: { id, name, x, y } }
  }))
}

function replaceTables(template, prefix, seats, stationSeats) {
  template.props = template.props.filter(p => !p.id.startsWith(prefix + '_')).concat(seats)
  // Keep the source activity stations at the desks/tables they serve.
  for (const [stationId, seatNumber] of Object.entries(stationSeats)) {
    const station = template.stations.find(s => s.id === stationId)
    const { x, y } = seats[seatNumber - 1].mark
    Object.assign(station.mark, { x, y })
  }
}

const classroomId = 'indoor_teaching_building'
const classroom = own(room(1180, 720, [
  ['lecture_podium', 'core:prop_c1c10c842b@1', '教师讲台', 590, 145],
  ['lecture_bulletin', 'core:bulletin_board@1', '课程公告板', 930, 92],
  ['lecture_instructor_seat', 'core:seat@2', '讲台座椅', 378, 125],
]), classroomId)
classroom.props.push(...seatGrid(classroomId, 'lecture_desk', 'core:reading_desk@1', '课桌与座椅',
  [165, 445, 925], [290, 565]))
town.building(classroomId, '教学楼', 'townhall', [2010, 516, 804, 492], {
  room: classroom,
  look: { roof: ['#778995', '#5a6d7c', '#3d5362'], roofing: 'slate', wall: 'brick', shape: 'hip' },
  place: place('教学设施', '阶前的石径连着学苑路。室内课桌分列中央过道两侧，北端设讲台。', ['讲台', '课桌', '座椅', '课程公告板']),
})
const libraryId = 'indoor_library'
const library = structuredClone(roomOf(source, libraryId))
const librarySeats = seatGrid(libraryId, 'reading_table', 'core:reading_desk@1', '图书馆阅览桌',
  [328, 820, 1080], [570, 840])
replaceTables(library, 'reading_table', librarySeats, {
  slot_botanist_record_plants_01: 1, slot_library_write_01: 4, slot_library_read_east_01: 6,
})
for (const p of library.props) {
  if (p.definition.startsWith('core:book-')) p.mark.y = 350
}
const cart = library.props.find(p => p.id.startsWith('returns_book_cart_'))
const returns = library.stations.find(s => s.id === 'slot_library_shelve_returns_01')
for (const { mark } of [cart, returns]) Object.assign(mark, { x: 310, y: 435 })
town.building(libraryId, '图书馆', 'colonnade', [3528, 470, 744, 530], {
  room: library,
  place: place('学术设施', '学苑路东端的柱廊图书馆，借还书柜台和高书架环绕阅览桌。', ['书架', '阅览桌', '借还书柜台']),
})
const diningId = 'indoor_dining_hall'
const dining = structuredClone(roomOf(source, diningId))
const diningSeats = seatGrid(diningId, 'dining_table', 'core:dining_table@2', '校园食堂餐桌',
  [286, 725, 1000], [712, 962])
replaceTables(dining, 'dining_table', diningSeats, {
  slot_dining_eat_west_01: 1, slot_dining_eat_west_02: 4,
  slot_dining_eat_east_01: 3, slot_dining_eat_east_02: 6,
})
town.building(diningId, '校园食堂', 'canteen', [1970, 2604, 630, 490], {
  room: dining,
  place: place('校园餐饮', '广场西南边的学生食堂，餐桌后的备餐间通过递餐口供应三餐。', ['餐桌', '厨房', '递餐口']),
})
town.building('indoor_flower_cafe', '校园咖啡厅', 'cafe', [3792, 2676, 624, 416], {
  place: place('校园餐饮', '东南角的花房咖啡厅，靠窗的桌椅面向林荫路。', ['咖啡机', '糕点展示柜', '花房座位']),
})

// All routes are explicitly laid out. The road locale is represented by the
// gateway forecourt below; the walkable street surfaces come from these edges.
const road = (id, points, width = 62, lamp) => town.road(id, points, width, { curve: false, lamp })
road('academic_walk', [[360, 1128], [4500, 1128]], 78)
road('west_perimeter', [[360, 1128], [360, 2280], [476, 2510], [600, 2650]], 52, 'lantern')
road('west_court_mid', [[360, 1704], [1836, 1704]], 56)
road('west_court_south', [[360, 2280], [1836, 2280]], 56)
road('west_avenue', [[1836, 1128], [1836, 2520], [1740, 2690], [1740, 3228]], 66)
road('plaza_west', [[1836, cy], [cx - fountainRadius, cy]], 82)
road('plaza_east', [[cx + fountainRadius, cy], [fieldX - trackX, cy]], 82)
road('plaza_north', [[cx, 1128], [cx, cy - fountainRadius]], 82)
road('plaza_south', [[cx, cy + fountainRadius], [cx, 3600]], 82)
road('plaza_circuit', arc(cx, cy, fountainRadius, fountainRadius, 0, 360, 48), 50, 'none')
road('east_avenue', [[3432, 1128], [3432, 3228]], 62)
road('south_avenue', [[1740, 3228], [4512, 3228]], 70)
road('athletic_lap', lap, 36, 'none')
road('athletic_entry', [[fieldX - trackX, fieldY], [fieldX - 420, fieldY]], 36, 'none')
road('athletic_north', [[fieldX, 1128], [fieldX, fieldY - trackY]], 48, 'lantern')
road('athletic_south', [[fieldX, fieldY + trackY], [fieldX, 2508], [4512, 2604], [4512, 3228]], 48, 'lantern')
const lakeWalk = arc(1032, 3072, 592, 342, 0, 360, 64)
road('lakeside_walk', lakeWalk, 46, 'lantern')
road('lake_east_access', [[1624, 3072], [1740, 3072]], 48, 'lantern')
const lakeNW = lakeWalk[40].map(Math.round)
road('lake_north_access', [[600, 2650], lakeNW], 46, 'lantern')
town.region(roadId, '林荫大道', 'road', rect(cx - 96, 3456, 192, 190), {
  label: [cx + 28, 3510],
  place: {
    ...place('校园道路', '校园南端的林荫入口。大道穿过中心广场，与宿舍区、教学区和运动场的步道相接。', ['林荫步道', '入口花箱']),
    ...arrival('avenue', cx, 3540),
  },
})

// Mown quadrangles and flowerbeds are separate from trees, so the primary
// sight lines from the dorms, fountain and classroom doors stay open.
for (const [id, box] of [
  ['north_west_quad', [1968, 1224, 680, 360]],
  ['north_east_quad', [2868, 1224, 448, 360]],
  ['south_west_quad', [1968, 2352, 624, 156]],
  ['south_east_quad', [2880, 2376, 432, 754]],
  ['library_green', [3594, 1224, 1296, 200]],
  ['cafe_terrace', [3612, 3296, 1020, 216]],
]) town.region(id, '', 'park', rect(...box), { decor: 'lawn' })
for (const [id, shape] of [
  ['dorm_north_grove', blob(1100, 405, 660, 120, 2)],
  ['library_back_grove', blob(3970, 255, 535, 81, 4)],
  ['academic_grove', blob(3108, 685, 148, 240, 12)],
  ['south_copse', blob(3240, 3490, 200, 130, 6)],
  ['lake_rear_grove', blob(1110, 2600, 425, 76, 8)],
  ['east_copse', blob(4780, 950, 125, 327, 7)],
]) town.region(id, '', 'park', shape, { decor: 'woods' })
for (const [id, shape] of [
  ['faculty_border', rect(2088, 1182, 520, 28)],
  ['library_border', rect(3648, 1182, 520, 28)],
  ['plaza_nw_flowers', rect(2328, 1620, 310, 46)],
  ['plaza_ne_flowers', rect(2878, 1620, 310, 46)],
  ['lake_border', rect(900, 3516, 430, 50)],
]) town.region(id, '', 'park', shape, { decor: 'meadow' })
const ornaments = {
  pavilion: [[1400, 2840]],
  blossom: [[504, 2808], [805, 2700], [1095, 2740], [1620, 2900], [2220, 1560], [3110, 1548], [3170, 2472], [4672, 2810]],
  cedar: [[1850, 490], [3060, 300], [4535, 670], [381, 3050], [520, 3350], [1420, 3500]],
  reeds: [[616, 3138], [820, 3284], [1430, 3088]],
  lily: [[726, 3096], [760, 3154], [1248, 3192], [1290, 3180]],
  rock: [[628, 3010], [1362, 3270]],
  lantern: [[2390, 1744], [3126, 1744], [2390, 2220], [3126, 2220], [1210, 3370], [1340, 2790]],
  planter: [[cx - 90, 3550], [cx + 90, 3550], [2262, 1080], [2570, 1080], [3828, 1074], [3984, 1074]],
  signpost: [[1884, 1898], [3515, 1884], [2850, 3264]],
}
for (const [kind, positions] of Object.entries(ornaments)) {
  for (const position of positions) town.standee(kind, position)
}

// The hand-painted markings use terrain-pixel resolution (6 map units) rather
// than the coarser vegetation cells. They decorate the field without splitting
// a walkable place or introducing artificial routing nodes.
function pitchPaint() {
  const cells = []
  const stroke = 9
  const boxLine = (x, y, left, right, top, bottom) =>
    x >= left - stroke / 2 && x <= right + stroke / 2 && y >= top - stroke / 2 && y <= bottom + stroke / 2 &&
    Math.min(Math.abs(x - left), Math.abs(x - right), Math.abs(y - top), Math.abs(y - bottom)) <= stroke / 2
  const laneLines = [-37, 0, 37].map(offset => band(arc(0, 0, trackX + offset, trackY + offset, 0, 360, 88), 7))
  for (let row = Math.floor((fieldY - trackY - 50) / 6); row <= (fieldY + trackY + 50) / 6; row++) {
    for (let col = Math.floor((fieldX - trackX - 50) / 6); col <= (fieldX + trackX + 50) / 6; col++) {
      const x = (col + 0.5) * 6 - fieldX, y = (row + 0.5) * 6 - fieldY
      const line = boxLine(x, y, -345, 345, -168, 168) ||
        boxLine(x, y, -345, -258, -84, 84) || boxLine(x, y, 258, 345, -84, 84) ||
        (Math.abs(x) <= stroke / 2 && Math.abs(y) < 168) || Math.abs(Math.hypot(x, y) - 57) <= stroke / 2 ||
        laneLines.some(shape => contains(shape, x, y))
      if (line) cells.push([col, row])
    }
  }
  return { id: 'athletic_markings', name: '', kind: 'field_paint', cell_size: 6, cells }
}

// Source interiors use their thresholds as arrival stations. Put each arrival
// inside the clear entry aisle; the existing outside/inside door passage stays
// intact. A same-room passage belongs to the graph without painting a street
// (layout.edges are the outdoor road surfaces in the HD-2D renderer).
function addInteriorArrivals({ layout, topology }) {
  for (const space of layout.spaces) {
    const place = topology.places.find(p => p.locale === space.id)
    const station = topology.stations.find(s => s.id === place.arrival_station)
    const mark = layout.stations.find(s => s.id === station.id)
    const portal = station.node
    const [x, doorY] = space.door_inside_local
    const y = doorY - Math.round(96 / space.unfold.scale)
    const node = 'arrival_aisle_' + space.id
    station.node = node
    Object.assign(mark, { x, y })
    layout.nodes.push({ id: node, kind: 'place_arrival', space: space.id, x, y })
    topology.passages.push({
      id: 'aisle_' + space.id, a: space.id, b: space.id, node_a: portal, node_b: node,
      minutes: Number(((doorY - y) * space.unfold.scale / 144).toFixed(4)),
      capabilities: ['通行', '视', '听'],
    })
  }
}

function campusGraph(map) {
  const { layout, topology } = map
  const spaces = new Map(layout.spaces.map(s => [s.id, s]))
  const marks = new Map(layout.props.map(p => [p.id, p]))
  const unfolded = ({ space, x, y }) => {
    const u = spaces.get(space)?.unfold
    return u ? [u.offset_x + u.scale * x, u.offset_y + u.scale * y] : [x, y]
  }
  const station = new Map(topology.stations.map(s => [s.id, s]))
  const transit = new Map(topology.locales.filter(l => l.kind === 'transit').map(l => [l.id, l]))
  const locales = topology.places.map(p => {
    const space = spaces.get(p.locale)
    let bounds
    if (space) {
      const [x, y] = unfolded({ space: p.locale, ...space.bounds })
      bounds = { x, y, width: space.bounds.width * space.unfold.scale, height: space.bounds.height * space.unfold.scale }
    }
    return {
      id: p.locale, name: p.name, category: p.type, indoor: !!space, bounds,
      arrival_node: station.get(p.arrival_station).node,
      props: topology.props.filter(prop => prop.locale === p.locale).map(prop => ({
        id: prop.id, name: prop.name, definition: prop.definition, position: unfolded(marks.get(prop.id)),
      })),
    }
  })
  const nodeLocale = new Map(locales.map(l => [l.arrival_node, l.id]))
  const nodes = layout.nodes.map(node => {
    const { id, space } = node
    const [x, y] = unfolded(node)
    return { id, space, locale: spaces.has(space) ? space : nodeLocale.get(id) ?? roadId, x, y }
  })
  const point = new Map(nodes.map(n => [n.id, [n.x, n.y]]))
  // Atlas edges describe street geometry. Door and indoor aisle passages
  // connect distinct nodes and each has its own explicit walking cost.
  const edges = layout.edges.map(e => ({
    id: e.id, from: e.from_node, to: e.to_node, minutes: transit.get(e.id).minutes, polyline: e.polyline,
  }))
  for (const p of topology.passages) {
    if (!p.capabilities.includes('通行') || p.node_a === p.node_b) continue
    edges.push({ id: p.id, from: p.node_a, to: p.node_b, minutes: p.minutes, polyline: [point.get(p.node_a), point.get(p.node_b)] })
  }

  // All source weights have four decimal places. Computing in integer units
  // preserves exact shortest distances, including half-slot boundaries.
  // Floyd–Warshall is small and deterministic for this campus-sized graph.
  const index = new Map(nodes.map((n, i) => [n.id, i]))
  const dist = nodes.map((_, i) => nodes.map((__, j) => i === j ? 0 : Infinity))
  for (const edge of edges) {
    const a = index.get(edge.from), b = index.get(edge.to)
    const cost = Math.round(edge.minutes * 10000)
    dist[a][b] = dist[b][a] = Math.min(dist[a][b], cost)
  }
  for (let k = 0; k < nodes.length; k++)
    for (let i = 0; i < nodes.length; i++)
      for (let j = 0; j < nodes.length; j++)
        dist[i][j] = Math.min(dist[i][j], dist[i][k] + dist[k][j])
  const matrix = (value) => Object.fromEntries(locales.map(origin => {
    const costs = dist[index.get(origin.arrival_node)]
    return [origin.id, Object.fromEntries(locales.map(destination => {
      const cost = costs[index.get(destination.arrival_node)]
      if (!Number.isFinite(cost)) throw Error('Unreachable destination: ' + origin.id + ' → ' + destination.id)
      return [destination.id, value(cost)]
    }))]
  }))
  // The illustrative campus is more compact than the original town atlas.
  // A full crossing takes about 21 minutes. Round once per complete trip,
  // never at intermediate intersections, doors or indoor aisles.
  const unitsPerMinute = 10000 * 2
  return { schema_version: 1, map_id: map.id, map_hash: map.content_hash, locales, nodes,
    edges: edges.map(e => ({ ...e, minutes: Math.round(e.minutes * 10000) / unitsPerMinute })),
    minutes: matrix(cost => cost / unitsPerMinute),
    slots_5min: matrix(cost => walkingSlots(cost / unitsPerMinute, 5)),
    slots_10min: matrix(cost => walkingSlots(cost / unitsPerMinute, 10)) }
}

const map = town.build()
addInteriorArrivals(map)
map.layout.regions.push(pitchPaint())
// The source map relies on the runtime catalogue for the names of its books.
// Bake the titles into the static document so the browser needs no catalogue.
const marks = new Map(map.layout.props.map(p => [p.id, p]))
for (const prop of map.topology.props) {
  if (!prop.name) {
    prop.name = propNames.get(prop.definition)
    if (!prop.name) throw Error('Missing display name for ' + prop.definition)
    marks.get(prop.id).name = prop.name
  }
}
seal(map)
const graph = campusGraph(map)
const publicDir = new URL('../public/', import.meta.url)
mkdirSync(publicDir, { recursive: true })
for (const [name, document] of [['campus_map.json', map], ['campus_topology.json', graph]]) {
  const json = JSON.stringify(document, null, 2).replace(/\[\s+(-?[\d.]+),\s+(-?[\d.]+)\s+\]/g, '[$1, $2]')
  writeFileSync(new URL(name, publicDir), json + '\n')
}
console.log(`Campus map: ${map.layout.canvas.width} × ${map.layout.canvas.height}, ${map.layout.spaces.length} buildings, ${graph.locales.length} locales, ${map.topology.props.length} props.`)
console.log(`Walking graph: ${graph.nodes.length} nodes, ${graph.edges.length} edges, ${graph.locales.length ** 2} reachable origin/destination pairs.`)
