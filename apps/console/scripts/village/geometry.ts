export type Point = readonly [number, number];

export interface AtlasObjectConfig {
  id: string;
  kind: string;
  depth_y: number;
  crop: readonly [number, number, number, number];
  mask_polygons: readonly (readonly Point[])[];
  collision_polygons: readonly (readonly Point[])[];
  render_layer?: "ground" | "world";
}

export interface AtlasLevel {
  version: number;
  map: {width: number; height: number};
  navigation: {
    cell_size: number;
    destination_min_distance: number;
    walkable_polygons: readonly (readonly Point[])[];
    central_loop: readonly Point[];
  };
  stations: readonly {
    id: string;
    agent_slots: readonly Point[];
  }[];
  objects: readonly AtlasObjectConfig[];
}

export interface LayeredObjectConfig {
  id: string;
  asset: string;
  position: Point;
  depth_y: number;
  collision_polygons: readonly (readonly Point[])[];
}

export interface LayeredLevel {
  version: number;
  map: {width: number; height: number; asset: string};
  navigation: {walkable_polygons: readonly (readonly Point[])[]};
  stations: readonly {id: string; agent_slots: readonly Point[]}[];
  boundaries: readonly {
    id: string;
    collision_polygons: readonly (readonly Point[])[];
  }[];
  portals: readonly {station_id: string; inside: Point; outside: Point}[];
  objects: readonly LayeredObjectConfig[];
}

export function pointOnSegment(point: Point, start: Point, end: Point): boolean {
  const cross =
    (point[1] - start[1]) * (end[0] - start[0]) -
    (point[0] - start[0]) * (end[1] - start[1]);
  if (Math.abs(cross) > 1e-9) return false;
  return (
    point[0] >= Math.min(start[0], end[0]) &&
    point[0] <= Math.max(start[0], end[0]) &&
    point[1] >= Math.min(start[1], end[1]) &&
    point[1] <= Math.max(start[1], end[1])
  );
}

export function pointInPolygon(point: Point, polygon: readonly Point[]): boolean {
  const [x, y] = point;
  let inside = false;
  let previous = polygon.length - 1;
  for (let current = 0; current < polygon.length; current += 1) {
    const currentPoint = polygon[current]!;
    const previousPoint = polygon[previous]!;
    if (pointOnSegment(point, previousPoint, currentPoint)) return true;
    const crosses =
      (currentPoint[1] > y) !== (previousPoint[1] > y) &&
      x <
        ((previousPoint[0] - currentPoint[0]) * (y - currentPoint[1])) /
          (previousPoint[1] - currentPoint[1] || Number.EPSILON) +
          currentPoint[0];
    if (crosses) inside = !inside;
    previous = current;
  }
  return inside;
}

export function footPointIsBlocked(
  level: AtlasLevel,
  point: Point,
  radius = 8,
): boolean {
  const [x, y] = point;
  const samples: readonly Point[] = [
    [x, y],
    [x - radius, y],
    [x + radius, y],
    [x, y - radius * 0.45],
    [x, y + radius * 0.45],
  ];
  return level.objects.some((objectConfig) =>
    objectConfig.collision_polygons.some((polygon) =>
      samples.some((sample) => pointInPolygon(sample, polygon)),
    ),
  );
}

export function pointIsWalkable(level: AtlasLevel, point: Point, radius = 8): boolean {
  return (
    level.navigation.walkable_polygons.some((polygon) => pointInPolygon(point, polygon)) &&
    !footPointIsBlocked(level, point, radius)
  );
}

export function segmentIsWalkable(level: AtlasLevel, start: Point, end: Point): boolean {
  const distance = Math.hypot(end[0] - start[0], end[1] - start[1]);
  const sampleCount = Math.max(1, Math.ceil(distance / 6));
  for (let index = 0; index <= sampleCount; index += 1) {
    const progress = index / sampleCount;
    const point: Point = [
      start[0] + (end[0] - start[0]) * progress,
      start[1] + (end[1] - start[1]) * progress,
    ];
    if (footPointIsBlocked(level, point)) return false;
  }
  return true;
}

function setDifference(expected: ReadonlySet<string>, actual: ReadonlySet<string>): string[] {
  return [...expected].filter((value) => !actual.has(value)).toSorted();
}

function key(x: number, y: number): string {
  return `${String(x)},${String(y)}`;
}

export function validateAtlasLevel(level: AtlasLevel): void {
  const issues: string[] = [];
  const mapSize = [level.map.width, level.map.height] as const;
  const objectsById = new Map(level.objects.map((objectConfig) => [objectConfig.id, objectConfig]));
  const requiredKinds = new Set([
    "workstation",
    "landscape",
    "lamp",
    "boundary",
    "storage",
    "bridge",
    "sign",
    "tree",
  ]);
  const presentKinds = new Set(level.objects.map((objectConfig) => objectConfig.kind));
  const missingKinds = setDifference(requiredKinds, presentKinds);
  if (missingKinds.length > 0) {
    issues.push(`object manifest is missing semantic kinds: ${missingKinds.join(", ")}`);
  }

  const requiredStationLayers = new Map<string, ReadonlySet<string>>([
    ["northwest", new Set(["northwest-table-chairs", "northwest-rear-structure", "northwest-front-rail"])],
    ["north", new Set(["north-table-chairs", "north-rear-structure", "north-front-rail"])],
    ["northeast", new Set(["northeast-table-chairs", "northeast-rear-structure", "northeast-front-wall"])],
    ["southwest", new Set(["southwest-table-chairs", "southwest-rear-structure", "southwest-front-rail"])],
    ["south", new Set(["south-table-chairs", "south-rear-structure", "south-front-wall"])],
    ["southeast", new Set(["southeast-table-chairs", "southeast-rear-structure", "southeast-front-wall"])],
  ]);
  const objectIds = new Set(objectsById.keys());
  for (const [stationId, requiredIds] of requiredStationLayers) {
    const missingIds = setDifference(requiredIds, objectIds);
    if (missingIds.length > 0) {
      issues.push(`${stationId} is missing world layers: ${missingIds.join(", ")}`);
    }
  }

  const requiredBridgeLayers = new Set([
    "west-bridge-back-rail",
    "west-bridge-front-rail",
    "red-bridge-back-rail",
    "red-bridge-front-rail",
    "east-bridge-back-rail",
    "east-bridge-front-rail",
  ]);
  const missingBridgeLayers = setDifference(requiredBridgeLayers, objectIds);
  if (missingBridgeLayers.length > 0) {
    issues.push(`bridges are missing split rails: ${missingBridgeLayers.join(", ")}`);
  }

  const gardenGround = objectsById.get("central-garden-ground");
  const gardenOccluder = objectsById.get("central-garden-occluder");
  if (!gardenGround || !gardenOccluder) {
    issues.push("central garden must have separate ground and occluder layers");
  } else {
    if (gardenGround.render_layer !== "ground" || gardenOccluder.render_layer !== "world") {
      issues.push("central garden layers use the wrong render order");
    }
    if (!level.navigation.central_loop.some((point) => point[1] < gardenOccluder.depth_y)) {
      issues.push("central loop has no route behind the garden occluder");
    }
    if (!level.navigation.central_loop.some((point) => point[1] > gardenOccluder.depth_y)) {
      issues.push("central loop has no route in front of the garden occluder");
    }
    const roadSamples: readonly Point[] = [
      [8, 112],
      [267, 112],
      [138, 8],
      [138, 220],
    ];
    for (const objectConfig of [gardenGround, gardenOccluder]) {
      if (
        roadSamples.some((sample) =>
          objectConfig.mask_polygons.some((polygon) => pointInPolygon(sample, polygon)),
        )
      ) {
        issues.push(`${objectConfig.id} mask includes outer stone-path pixels`);
      }
    }
  }

  for (const objectConfig of level.objects) {
    const [cropX, cropY, width, height] = objectConfig.crop;
    if (
      cropX < 0 ||
      cropY < 0 ||
      cropX + width > mapSize[0] ||
      cropY + height > mapSize[1]
    ) {
      issues.push(`${objectConfig.id} crop exceeds the map`);
    }
    if (objectConfig.mask_polygons.length === 0) {
      issues.push(`${objectConfig.id} has no visual mask`);
    }
    if (
      (objectConfig.render_layer ?? "world") === "world" &&
      !(cropY <= objectConfig.depth_y && objectConfig.depth_y <= cropY + height)
    ) {
      issues.push(`${objectConfig.id} depth pivot is outside its crop`);
    }
    for (const polygon of objectConfig.mask_polygons) {
      if (
        polygon.some(
          ([x, y]) => x < 0 || y < 0 || x > width || y > height,
        )
      ) {
        issues.push(`${objectConfig.id} visual mask exceeds its crop`);
      }
    }
    for (const polygon of objectConfig.collision_polygons) {
      if (
        polygon.some(
          ([x, y]) => x < 0 || y < 0 || x > mapSize[0] || y > mapSize[1],
        )
      ) {
        issues.push(`${objectConfig.id} collision exceeds the map`);
      }
    }
  }

  for (const station of level.stations) {
    station.agent_slots.forEach((slot, index) => {
      if (footPointIsBlocked(level, slot)) {
        issues.push(`${station.id} Agent slot ${String(index)} intersects a collision body`);
      }
    });
  }

  const cellSize = level.navigation.cell_size;
  const gridWidth = Math.ceil(mapSize[0] / cellSize);
  const gridHeight = Math.ceil(mapSize[1] / cellSize);
  const walkableCells = new Map<string, readonly [number, number]>();
  for (let y = 0; y < gridHeight; y += 1) {
    for (let x = 0; x < gridWidth; x += 1) {
      const point: Point = [
        Math.min(mapSize[0] - 1, x * cellSize + cellSize / 2),
        Math.min(mapSize[1] - 1, y * cellSize + cellSize / 2),
      ];
      if (pointIsWalkable(level, point)) walkableCells.set(key(x, y), [x, y]);
    }
  }
  if (walkableCells.size === 0) {
    issues.push("navigation grid has no walkable cells");
  } else {
    const unseen = new Map(walkableCells);
    const components: (readonly [number, number])[][] = [];
    while (unseen.size > 0) {
      const first = unseen.values().next().value;
      if (!first) break;
      unseen.delete(key(first[0], first[1]));
      const component: (readonly [number, number])[] = [first];
      const frontier: (readonly [number, number])[] = [first];
      while (frontier.length > 0) {
        const [x, y] = frontier.pop()!;
        for (const [dx, dy] of [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ] as const) {
          const neighborKey = key(x + dx, y + dy);
          const neighbor = unseen.get(neighborKey);
          if (!neighbor) continue;
          unseen.delete(neighborKey);
          component.push(neighbor);
          frontier.push(neighbor);
        }
      }
      components.push(component);
    }
    const largestComponent = components.toSorted((left, right) => right.length - left.length)[0]!;
    const coverage = largestComponent.length / walkableCells.size;
    if (coverage < 0.9) {
      issues.push(`navigation grid is fragmented; largest component covers only ${(coverage * 100).toFixed(1)}%`);
    }
    if (largestComponent.length < 500) {
      issues.push("navigation grid is too small for varied random destinations");
    }
  }

  if (issues.length > 0) {
    throw new Error(`Village level validation failed:\n- ${issues.join("\n- ")}`);
  }
}
