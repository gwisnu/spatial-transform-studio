import DxfParser from 'dxf-parser';
import * as toGeoJSON from '@tmcw/togeojson';
import shp from 'shpjs';
import JSZip from 'jszip';
import { CRS, SpatialLayer } from '../../types/spatial';
import { calculateBounds, transformGeoJSON, transformCoordinate } from '../coordinateTransform';

/**
 * Extract summary fields metadata from GeoJSON properties
 */
export function extractFields(features: GeoJSON.Feature[]): { name: string; type: 'string' | 'number' | 'boolean' }[] {
  const fieldMap = new Map<string, 'string' | 'number' | 'boolean'>();

  for (const f of features.slice(0, 100)) {
    if (f.properties) {
      for (const [key, val] of Object.entries(f.properties)) {
        if (!fieldMap.has(key)) {
          let type: 'string' | 'number' | 'boolean' = 'string';
          if (typeof val === 'number') type = 'number';
          else if (typeof val === 'boolean') type = 'boolean';
          fieldMap.set(key, type);
        }
      }
    }
  }

  return Array.from(fieldMap.entries()).map(([name, type]) => ({ name, type }));
}

/**
 * Detect geometry types in FeatureCollection
 */
export function detectGeometryTypes(features: GeoJSON.Feature[]): string[] {
  const set = new Set<string>();
  for (const f of features) {
    if (f.geometry?.type) {
      set.add(f.geometry.type);
    }
  }
  return Array.from(set);
}

/**
 * Parse GeoJSON or JSON string / buffer
 */
export async function parseGeoJSON(
  fileContent: string,
  fileName: string,
  sourceCRS: CRS
): Promise<Omit<SpatialLayer, 'id' | 'color' | 'opacity' | 'lineWidth' | 'pointSize' | 'visible' | 'createdAt'>> {
  const parsed = JSON.parse(fileContent);
  let featureCollection: GeoJSON.FeatureCollection;

  if (parsed.type === 'FeatureCollection' && Array.isArray(parsed.features)) {
    featureCollection = parsed;
  } else if (parsed.type === 'Feature') {
    featureCollection = {
      type: 'FeatureCollection',
      features: [parsed],
    };
  } else if (parsed.type && parsed.coordinates) {
    featureCollection = {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {},
        geometry: parsed,
      }],
    };
  } else {
    throw new Error('File does not appear to contain valid GeoJSON geometry');
  }

  // Ensure every feature has an ID
  featureCollection.features = featureCollection.features.map((f, i) => ({
    ...f,
    id: f.id ?? `feat_${Date.now()}_${i}`,
    properties: f.properties || {},
  }));

  // Convert to WGS84 for MapLibre
  const wgs84GeoJSON = transformGeoJSON(featureCollection, sourceCRS, 'EPSG:4326');
  const bounds = calculateBounds(wgs84GeoJSON);
  const geometryTypes = detectGeometryTypes(wgs84GeoJSON.features);
  const fields = extractFields(wgs84GeoJSON.features);

  return {
    name: fileName.replace(/\.[^/.]+$/, ''),
    originalFileName: fileName,
    format: 'geojson',
    sourceCRS,
    geojson: wgs84GeoJSON,
    featureCount: wgs84GeoJSON.features.length,
    geometryTypes,
    bounds,
    fields,
  };
}

export interface ParsedLayerOutput {
  layerData: Omit<SpatialLayer, 'id' | 'color' | 'opacity' | 'lineWidth' | 'pointSize' | 'visible' | 'createdAt'>;
  category: 'polygon' | 'line' | 'point' | 'mixed';
}

/**
 * Parse DXF file content (Points, Lines, Polylines, 3DFaces, Text)
 * Supports automatically separating into distinct layers by entity / geometry type
 */
export async function parseDXF(
  fileContent: string,
  fileName: string,
  sourceCRS: CRS,
  separateByEntityType: boolean = true
): Promise<ParsedLayerOutput[]> {
  const parser = new DxfParser();
  let dxfData: any;
  try {
    dxfData = parser.parseSync(fileContent);
  } catch (err: any) {
    throw new Error(`Failed to parse DXF structure: ${err?.message || 'Invalid DXF'}`);
  }

  if (!dxfData || !dxfData.entities || dxfData.entities.length === 0) {
    throw new Error('No supported entities found in DXF file');
  }

  const polygonFeatures: GeoJSON.Feature[] = [];
  const lineFeatures: GeoJSON.Feature[] = [];
  const pointFeatures: GeoJSON.Feature[] = [];

  for (let i = 0; i < dxfData.entities.length; i++) {
    const entity = dxfData.entities[i];
    const props: Record<string, any> = {
      layer: entity.layer || '0',
      handle: entity.handle || `h_${i}`,
      color: entity.color !== undefined ? String(entity.color) : 'Default',
      lineType: entity.lineType || 'Continuous',
      entityType: entity.type,
    };

    switch (entity.type) {
      case 'POINT': {
        if (entity.position) {
          pointFeatures.push({
            type: 'Feature',
            id: `dxf_${i}`,
            properties: props,
            geometry: {
              type: 'Point',
              coordinates: [entity.position.x, entity.position.y],
            },
          });
        }
        break;
      }
      case 'LINE': {
        if (entity.vertices && entity.vertices.length >= 2) {
          lineFeatures.push({
            type: 'Feature',
            id: `dxf_${i}`,
            properties: props,
            geometry: {
              type: 'LineString',
              coordinates: [
                [entity.vertices[0].x, entity.vertices[0].y],
                [entity.vertices[1].x, entity.vertices[1].y],
              ],
            },
          });
        }
        break;
      }
      case 'LWPOLYLINE':
      case 'POLYLINE': {
        if (entity.vertices && entity.vertices.length >= 2) {
          const coords = entity.vertices.map((v: any) => [v.x, v.y]);
          const isClosed = entity.shape === true || entity.closed === true;

          if (isClosed && coords.length >= 3) {
            const ring = [...coords];
            if (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) {
              ring.push([ring[0][0], ring[0][1]]);
            }
            polygonFeatures.push({
              type: 'Feature',
              id: `dxf_${i}`,
              properties: { ...props, isClosed: true },
              geometry: {
                type: 'Polygon',
                coordinates: [ring],
              },
            });
          } else {
            lineFeatures.push({
              type: 'Feature',
              id: `dxf_${i}`,
              properties: { ...props, isClosed: false },
              geometry: {
                type: 'LineString',
                coordinates: coords,
              },
            });
          }
        }
        break;
      }
      case '3DFACE': {
        if (entity.vertices && entity.vertices.length >= 3) {
          const ring = entity.vertices.map((v: any) => [v.x, v.y]);
          ring.push([ring[0][0], ring[0][1]]);
          polygonFeatures.push({
            type: 'Feature',
            id: `dxf_${i}`,
            properties: props,
            geometry: {
              type: 'Polygon',
              coordinates: [ring],
            },
          });
        }
        break;
      }
      case 'TEXT':
      case 'MTEXT': {
        if (entity.position) {
          pointFeatures.push({
            type: 'Feature',
            id: `dxf_${i}`,
            properties: { ...props, text: entity.text || entity.string || '' },
            geometry: {
              type: 'Point',
              coordinates: [entity.position.x, entity.position.y],
            },
          });
        }
        break;
      }
      case 'CIRCLE': {
        if (entity.center && entity.radius) {
          const segments = 32;
          const ring: [number, number][] = [];
          for (let s = 0; s <= segments; s++) {
            const angle = (s / segments) * 2 * Math.PI;
            ring.push([
              entity.center.x + entity.radius * Math.cos(angle),
              entity.center.y + entity.radius * Math.sin(angle),
            ]);
          }
          polygonFeatures.push({
            type: 'Feature',
            id: `dxf_${i}`,
            properties: { ...props, radius: entity.radius },
            geometry: {
              type: 'Polygon',
              coordinates: [ring],
            },
          });
        }
        break;
      }
      default:
        break;
    }
  }

  const totalFeatures = polygonFeatures.length + lineFeatures.length + pointFeatures.length;
  if (totalFeatures === 0) {
    throw new Error('DXF file contained no parseable point, line, or polygon geometry');
  }

  const baseName = fileName.replace(/\.[^/.]+$/, '');
  const results: ParsedLayerOutput[] = [];

  // If user requested automatic separation and there are multiple types:
  if (separateByEntityType) {
    if (polygonFeatures.length > 0) {
      const rawColl: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: polygonFeatures };
      const wgs84 = transformGeoJSON(rawColl, sourceCRS, 'EPSG:4326');
      results.push({
        layerData: {
          name: `${baseName} - Polygons`,
          originalFileName: fileName,
          format: 'dxf',
          sourceCRS,
          geojson: wgs84,
          featureCount: wgs84.features.length,
          geometryTypes: ['Polygon'],
          bounds: calculateBounds(wgs84),
          fields: extractFields(wgs84.features),
        },
        category: 'polygon',
      });
    }

    if (lineFeatures.length > 0) {
      const rawColl: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: lineFeatures };
      const wgs84 = transformGeoJSON(rawColl, sourceCRS, 'EPSG:4326');
      results.push({
        layerData: {
          name: `${baseName} - Lines`,
          originalFileName: fileName,
          format: 'dxf',
          sourceCRS,
          geojson: wgs84,
          featureCount: wgs84.features.length,
          geometryTypes: ['LineString'],
          bounds: calculateBounds(wgs84),
          fields: extractFields(wgs84.features),
        },
        category: 'line',
      });
    }

    if (pointFeatures.length > 0) {
      const rawColl: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: pointFeatures };
      const wgs84 = transformGeoJSON(rawColl, sourceCRS, 'EPSG:4326');
      results.push({
        layerData: {
          name: `${baseName} - Points`,
          originalFileName: fileName,
          format: 'dxf',
          sourceCRS,
          geojson: wgs84,
          featureCount: wgs84.features.length,
          geometryTypes: ['Point'],
          bounds: calculateBounds(wgs84),
          fields: extractFields(wgs84.features),
        },
        category: 'point',
      });
    }
  } else {
    // Combined layer
    const allFeatures = [...polygonFeatures, ...lineFeatures, ...pointFeatures];
    const rawColl: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: allFeatures };
    const wgs84 = transformGeoJSON(rawColl, sourceCRS, 'EPSG:4326');
    results.push({
      layerData: {
        name: baseName,
        originalFileName: fileName,
        format: 'dxf',
        sourceCRS,
        geojson: wgs84,
        featureCount: wgs84.features.length,
        geometryTypes: detectGeometryTypes(wgs84.features),
        bounds: calculateBounds(wgs84),
        fields: extractFields(wgs84.features),
      },
      category: 'mixed',
    });
  }

  return results;
}

/**
 * Parse KML or KMZ files
 */
export async function parseKML(
  fileData: string | ArrayBuffer,
  fileName: string,
  sourceCRS: CRS
): Promise<Omit<SpatialLayer, 'id' | 'color' | 'opacity' | 'lineWidth' | 'pointSize' | 'visible' | 'createdAt'>> {
  let kmlText = '';

  if (typeof fileData === 'string') {
    kmlText = fileData;
  } else {
    // Check if it's a KMZ (ZIP)
    try {
      const zip = await JSZip.loadAsync(fileData);
      const kmlFile = Object.values(zip.files).find((f) => f.name.toLowerCase().endsWith('.kml'));
      if (kmlFile) {
        kmlText = await kmlFile.async('text');
      } else {
        kmlText = new TextDecoder().decode(fileData);
      }
    } catch {
      kmlText = new TextDecoder().decode(fileData);
    }
  }

  const parser = new DOMParser();
  const kmlDom = parser.parseFromString(kmlText, 'text/xml');
  const parsedGeo = toGeoJSON.kml(kmlDom);

  if (!parsedGeo || !parsedGeo.features || parsedGeo.features.length === 0) {
    throw new Error('KML file contained no valid placemarks or vector features');
  }

  const features: GeoJSON.Feature[] = parsedGeo.features
    .filter((f): f is typeof f & { geometry: NonNullable<typeof f.geometry> } => f.geometry !== null && f.geometry !== undefined)
    .map((f, i) => ({
      ...f,
      id: f.id ?? `kml_${i}`,
      properties: f.properties || {},
    }));

  const rawCollection: GeoJSON.FeatureCollection = {
    type: 'FeatureCollection',
    features,
  };

  // Usually KML is in WGS84 (EPSG:4326), but user can override if it's local grid or UTM
  const wgs84GeoJSON = transformGeoJSON(rawCollection, sourceCRS, 'EPSG:4326');
  const bounds = calculateBounds(wgs84GeoJSON);
  const geometryTypes = detectGeometryTypes(wgs84GeoJSON.features);
  const fields = extractFields(wgs84GeoJSON.features);

  return {
    name: fileName.replace(/\.[^/.]+$/, ''),
    originalFileName: fileName,
    format: 'kml',
    sourceCRS,
    geojson: wgs84GeoJSON,
    featureCount: wgs84GeoJSON.features.length,
    geometryTypes,
    bounds,
    fields,
  };
}

/**
 * Parse Shapefile (.zip or ArrayBuffer) using shpjs
 */
export async function parseShapefile(
  buffer: ArrayBuffer,
  fileName: string,
  sourceCRS: CRS
): Promise<Omit<SpatialLayer, 'id' | 'color' | 'opacity' | 'lineWidth' | 'pointSize' | 'visible' | 'createdAt'>> {
  let geojsonResult: any;
  try {
    geojsonResult = await shp(buffer);
  } catch (err: any) {
    throw new Error(`Shapefile parsing error: ${err?.message || 'Invalid Shapefile archive. Make sure it contains .shp and .dbf files'}`);
  }

  let featureCollection: GeoJSON.FeatureCollection;
  if (Array.isArray(geojsonResult)) {
    // If archive had multiple layers, merge them or pick first
    featureCollection = geojsonResult[0] || { type: 'FeatureCollection', features: [] };
  } else if (geojsonResult && geojsonResult.type === 'FeatureCollection') {
    featureCollection = geojsonResult;
  } else {
    throw new Error('Parsed Shapefile did not yield a valid FeatureCollection');
  }

  featureCollection.features = featureCollection.features.map((f, i) => ({
    ...f,
    id: f.id ?? `shp_${i}`,
    properties: f.properties || {},
  }));

  // Re-project from sourceCRS to WGS84
  const wgs84GeoJSON = transformGeoJSON(featureCollection, sourceCRS, 'EPSG:4326');
  const bounds = calculateBounds(wgs84GeoJSON);
  const geometryTypes = detectGeometryTypes(wgs84GeoJSON.features);
  const fields = extractFields(wgs84GeoJSON.features);

  return {
    name: fileName.replace(/\.[^/.]+$/, ''),
    originalFileName: fileName,
    format: 'shapefile',
    sourceCRS,
    geojson: wgs84GeoJSON,
    featureCount: wgs84GeoJSON.features.length,
    geometryTypes,
    bounds,
    fields,
  };
}

/**
 * Rapidly extract raw, unprojected features from a file to inspect coordinates and guess CRS
 */
export async function extractRawFeaturesFromFile(file: File): Promise<GeoJSON.Feature[]> {
  const fileName = file.name;
  const ext = fileName.split('.').pop()?.toLowerCase();

  if (ext === 'geojson' || ext === 'json') {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (parsed.type === 'FeatureCollection' && Array.isArray(parsed.features)) {
      return parsed.features;
    } else if (parsed.type === 'Feature') {
      return [parsed];
    }
    return [];
  } else if (ext === 'dxf') {
    const text = await file.text();
    const parser = new DxfParser();
    const dxfData: any = parser.parseSync(text);
    if (!dxfData || !dxfData.entities) return [];

    const raw: GeoJSON.Feature[] = [];
    for (let i = 0; i < Math.min(dxfData.entities.length, 500); i++) {
      const e = dxfData.entities[i];
      if (e.type === 'POINT' && e.position) {
        raw.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [e.position.x, e.position.y] } });
      } else if (e.type === 'LINE' && e.vertices && e.vertices.length >= 2) {
        raw.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[e.vertices[0].x, e.vertices[0].y], [e.vertices[1].x, e.vertices[1].y]] } });
      } else if ((e.type === 'LWPOLYLINE' || e.type === 'POLYLINE') && e.vertices && e.vertices.length >= 2) {
        const coords = e.vertices.map((v: any) => [v.x, v.y]);
        raw.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } });
      } else if (e.type === '3DFACE' && e.vertices && e.vertices.length >= 3) {
        raw.push({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [e.vertices.map((v: any) => [v.x, v.y])] } });
      }
    }
    return raw;
  } else if (ext === 'kml') {
    const text = await file.text();
    const parser = new DOMParser();
    const kmlDom = parser.parseFromString(text, 'text/xml');
    const parsedGeo = toGeoJSON.kml(kmlDom);
    return parsedGeo.features.filter((f): f is typeof f & { geometry: NonNullable<typeof f.geometry> } => f.geometry !== null && f.geometry !== undefined);
  } else if (ext === 'kmz' || ext === 'zip' || ext === 'shp') {
    const buffer = await file.arrayBuffer();
    if (ext === 'kmz') {
      const zip = await JSZip.loadAsync(buffer);
      const kmlFile = Object.values(zip.files).find((f) => f.name.toLowerCase().endsWith('.kml'));
      if (kmlFile) {
        const kmlText = await kmlFile.async('text');
        const kmlDom = new DOMParser().parseFromString(kmlText, 'text/xml');
        const parsedGeo = toGeoJSON.kml(kmlDom);
        return parsedGeo.features.filter((f): f is typeof f & { geometry: NonNullable<typeof f.geometry> } => f.geometry !== null && f.geometry !== undefined);
      }
    }
    const geojsonResult: any = await shp(buffer);
    if (Array.isArray(geojsonResult)) return geojsonResult[0]?.features || [];
    if (geojsonResult && geojsonResult.features) return geojsonResult.features;
    return [];
  } else if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
    const text = await file.text();
    const inspection = inspectCSV(text);
    if (inspection.sampleCoordinates.length > 0) {
      return inspection.sampleCoordinates.map((coord, idx) => ({
        type: 'Feature',
        id: `raw_csv_${idx}`,
        properties: {},
        geometry: {
          type: 'Point',
          coordinates: coord,
        },
      }));
    }
    return [];
  } else if (ext === 'str') {
    const text = await file.text();
    const inspection = inspectSurpacSTR(text);
    if (inspection.sampleCoordinates.length > 0) {
      return inspection.sampleCoordinates.map((coord, idx) => ({
        type: 'Feature',
        id: `raw_str_${idx}`,
        properties: {},
        geometry: {
          type: 'Point',
          coordinates: coord,
        },
      }));
    }
    return [];
  }

  return [];
}

export interface CSVInspection {
  columns: string[];
  delimiter: string;
  previewRows: Record<string, string>[];
  totalRows: number;
  guessedX: string;
  guessedY: string;
  sampleCoordinates: [number, number][];
}

/**
 * Split a delimited line handling quoted values
 */
export function parseDelimitedLine(line: string, delimiter: string): string[] {
  if (delimiter === 'whitespace') {
    return line.trim().split(/\s+/);
  }
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"' || char === "'") {
      if (inQuotes && line[i + 1] === char) {
        current += char;
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === delimiter && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * Auto-detect delimiter from text
 */
export function detectDelimiter(text: string): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(0, 5);
  if (lines.length === 0) return ',';

  const delimiters = [',', ';', '\t', '|'];
  let bestDelim = ',';
  let bestCount = -1;

  for (const d of delimiters) {
    const counts = lines.map((l) => parseDelimitedLine(l, d).length);
    const avg = counts.reduce((a, b) => a + b, 0) / counts.length;
    const isConsistent = counts.every((c) => c === counts[0]);
    if (isConsistent && counts[0] > 1 && counts[0] > bestCount) {
      bestCount = counts[0];
      bestDelim = d;
    } else if (avg > 1 && avg > bestCount) {
      bestCount = avg;
      bestDelim = d;
    }
  }

  return bestDelim;
}

/**
 * Inspect CSV text and return columns, preview rows, and guessed coordinate columns
 */
export function inspectCSV(text: string, customDelimiter?: string): CSVInspection {
  const delimiter = customDelimiter || detectDelimiter(text);
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return {
      columns: [],
      delimiter,
      previewRows: [],
      totalRows: 0,
      guessedX: '',
      guessedY: '',
      sampleCoordinates: [],
    };
  }

  const headerLine = lines[0];
  const columns = parseDelimitedLine(headerLine, delimiter).map((col) =>
    col.replace(/^["']|["']$/g, '').trim()
  );

  const previewRows: Record<string, string>[] = [];
  const sampleCoordinates: [number, number][] = [];

  // Guess X and Y column names
  let guessedX = '';
  let guessedY = '';

  const xCandidates = ['longitude', 'lon', 'long', 'x', 'easting', 'east', 'xcoord', 'x_coord', 'ttp_e', 'utm_e'];
  const yCandidates = ['latitude', 'lat', 'y', 'northing', 'north', 'ycoord', 'y_coord', 'ttp_n', 'utm_n'];

  for (const col of columns) {
    const lower = col.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!guessedX && xCandidates.includes(lower)) {
      guessedX = col;
    }
    if (!guessedY && yCandidates.includes(lower)) {
      guessedY = col;
    }
  }

  // Fallback heuristic if not exact
  if (!guessedX) {
    guessedX = columns.find((c) => /^(x|lon|east)/i.test(c.trim())) || columns[0] || '';
  }
  if (!guessedY) {
    guessedY = columns.find((c) => /^(y|lat|north)/i.test(c.trim())) || (columns[1] || columns[0] || '');
  }

  for (let i = 1; i < Math.min(lines.length, 6); i++) {
    const vals = parseDelimitedLine(lines[i], delimiter);
    const rowObj: Record<string, string> = {};
    columns.forEach((col, cIdx) => {
      rowObj[col] = vals[cIdx] !== undefined ? vals[cIdx].replace(/^["']|["']$/g, '').trim() : '';
    });
    previewRows.push(rowObj);

    if (guessedX && guessedY && rowObj[guessedX] && rowObj[guessedY]) {
      const x = parseFloat(rowObj[guessedX]);
      const y = parseFloat(rowObj[guessedY]);
      if (!isNaN(x) && !isNaN(y)) {
        sampleCoordinates.push([x, y]);
      }
    }
  }

  return {
    columns,
    delimiter,
    previewRows,
    totalRows: Math.max(0, lines.length - 1),
    guessedX,
    guessedY,
    sampleCoordinates,
  };
}

/**
 * Parse CSV into SpatialLayer point FeatureCollection with CRS transform
 */
export async function parseCSV(
  text: string,
  fileName: string,
  options: {
    delimiter: string;
    xColumn: string;
    yColumn: string;
    sourceCRS: CRS;
  }
): Promise<Omit<SpatialLayer, 'id' | 'color' | 'opacity' | 'lineWidth' | 'pointSize' | 'visible' | 'createdAt'>> {
  const { delimiter, xColumn, yColumn, sourceCRS } = options;
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    throw new Error('CSV file must contain a header row and at least one data row.');
  }

  const columns = parseDelimitedLine(lines[0], delimiter).map((c) =>
    c.replace(/^["']|["']$/g, '').trim()
  );

  const xIdx = columns.indexOf(xColumn);
  const yIdx = columns.indexOf(yColumn);

  if (xIdx === -1 || yIdx === -1) {
    throw new Error(`Specified coordinate columns (${xColumn}, ${yColumn}) were not found in the CSV header.`);
  }

  const features: GeoJSON.Feature[] = [];

  for (let i = 1; i < lines.length; i++) {
    const vals = parseDelimitedLine(lines[i], delimiter);
    const xRaw = vals[xIdx]?.replace(/^["']|["']$/g, '').trim();
    const yRaw = vals[yIdx]?.replace(/^["']|["']$/g, '').trim();

    if (!xRaw || !yRaw) continue;
    const x = parseFloat(xRaw);
    const y = parseFloat(yRaw);
    if (isNaN(x) || isNaN(y)) continue;

    // Transform coordinate [x, y] from sourceCRS to WGS84 EPSG:4326
    const [wgs84Lng, wgs84Lat] = transformCoordinate([x, y], sourceCRS, 'EPSG:4326');

    // Build row properties
    const props: Record<string, any> = {};
    columns.forEach((col, cIdx) => {
      const v = vals[cIdx]?.replace(/^["']|["']$/g, '').trim() ?? '';
      const num = Number(v);
      props[col] = !isNaN(num) && v !== '' ? num : v;
    });

    features.push({
      type: 'Feature',
      id: `pt_${i}`,
      properties: props,
      geometry: {
        type: 'Point',
        coordinates: [wgs84Lng, wgs84Lat],
      },
    });
  }

  if (features.length === 0) {
    throw new Error('No valid point coordinates could be parsed using the selected columns.');
  }

  const collection: GeoJSON.FeatureCollection = {
    type: 'FeatureCollection',
    features,
  };

  const bounds = calculateBounds(collection);

  return {
    name: fileName.replace(/\.[^/.]+$/, ''),
    originalFileName: fileName,
    format: 'csv',
    sourceCRS,
    geojson: collection,
    featureCount: collection.features.length,
    geometryTypes: ['Point'],
    bounds,
    fields: extractFields(collection.features),
  };
}

// ============================================================================
// GEOVIA Surpac String (.str) Parser & Inspector
// Standard format:
//   Row 1: Header (location, date, purpose, memo)
//   Row 2: Axis record (0, 0.000, 0.000, 0.000, 0.000, 0.000, 0.000)
//   Row 3+: Data records (string#, Y [Northing], X [Easting], Z [Elev], D1, D2, ...)
//   Terminators: string# == 0 ends a segment; 0, 0, 0, 0, END marks EOF
// ============================================================================

export type STRGeometryMode = 'auto' | 'point' | 'polyline' | 'polygon';
export type STRCoordOrder = 'YXZ' | 'XYZ';

export interface STRVertex {
  stringNo: string;
  x: number; // Easting / Lon
  y: number; // Northing / Lat
  z: number; // Elevation
  descriptions: string[];
  lineNumber: number;
}

export interface STRSegment {
  stringNo: string;
  segmentIndex: number;
  vertices: STRVertex[];
  isClosed: boolean;
}

export interface STRInspection {
  headerLine1: string;
  headerLine2: string;
  dataStartRow: number;
  coordOrder: STRCoordOrder;
  totalVertices: number;
  totalSegments: number;
  uniqueStrings: string[];
  maxDescFields: number;
  detectedCounts: {
    polygons: number;
    polylines: number;
    points: number;
  };
  previewRows: {
    lineNumber: number;
    stringNo: string;
    y: number;
    x: number;
    z: number;
    descriptions: string[];
  }[];
  sampleCoordinates: [number, number][];
}

function extractSTRSegments(
  text: string,
  dataStartRow: number = 3,
  coordOrder: STRCoordOrder = 'YXZ'
): {
  headerLine1: string;
  headerLine2: string;
  segments: STRSegment[];
  allVertices: STRVertex[];
  maxDescFields: number;
} {
  const rawLines = text.split(/\r?\n/);
  const headerLine1 = rawLines[0]?.trim() || '';
  const headerLine2 = rawLines[1]?.trim() || '';

  const startIndex = Math.max(0, dataStartRow - 1);
  const segments: STRSegment[] = [];
  const allVertices: STRVertex[] = [];

  let currentStringNo: string | null = null;
  let currentVertices: STRVertex[] = [];
  let maxDescFields = 0;

  const flushSegment = () => {
    if (currentStringNo !== null && currentVertices.length > 0) {
      const first = currentVertices[0];
      const last = currentVertices[currentVertices.length - 1];
      const isClosed =
        currentVertices.length >= 4 &&
        Math.abs(first.x - last.x) <= 1e-6 &&
        Math.abs(first.y - last.y) <= 1e-6;

      segments.push({
        stringNo: currentStringNo,
        segmentIndex: segments.length + 1,
        vertices: currentVertices,
        isClosed,
      });
    }
    currentStringNo = null;
    currentVertices = [];
  };

  for (let i = startIndex; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;

    const fields = parseDelimitedLine(trimmed, ',');
    if (fields.length < 3) continue;

    const rawStrNo = fields[0].replace(/^["']|["']$/g, '').trim();
    const numStrNo = Number(rawStrNo);

    // String# 0 marks segment termination or END of file
    if (rawStrNo === '0' || (!isNaN(numStrNo) && numStrNo === 0 && rawStrNo !== '')) {
      flushSegment();
      const hasEndMarker = fields.slice(4).some((f) => f.trim().toUpperCase() === 'END');
      if (hasEndMarker) {
        break;
      }
      continue;
    }

    const c1 = parseFloat(fields[1]);
    const c2 = parseFloat(fields[2]);
    const c3 = fields[3] !== undefined && fields[3].trim() !== '' ? parseFloat(fields[3]) : 0;

    if (isNaN(c1) || isNaN(c2)) {
      continue;
    }

    const y = coordOrder === 'YXZ' ? c1 : c2;
    const x = coordOrder === 'YXZ' ? c2 : c1;
    const z = isNaN(c3) ? 0 : c3;

    // Extract description fields D1, D2, ... ignoring trailing empty comma slot
    const rawDescs = fields.slice(4).map((d) => d.replace(/^["']|["']$/g, '').trim());
    let lastNonEmptyIdx = -1;
    for (let d = rawDescs.length - 1; d >= 0; d--) {
      if (rawDescs[d] !== '') {
        lastNonEmptyIdx = d;
        break;
      }
    }
    const descriptions = lastNonEmptyIdx >= 0 ? rawDescs.slice(0, lastNonEmptyIdx + 1) : [];
    if (descriptions.length > maxDescFields) {
      maxDescFields = descriptions.length;
    }

    // If string# changed without an explicit 0 terminator, start a new segment
    if (currentStringNo !== null && currentStringNo !== rawStrNo) {
      flushSegment();
    }

    const vertex: STRVertex = {
      stringNo: rawStrNo,
      x,
      y,
      z,
      descriptions,
      lineNumber: i + 1,
    };

    currentStringNo = rawStrNo;
    currentVertices.push(vertex);
    allVertices.push(vertex);
  }

  flushSegment();

  return {
    headerLine1,
    headerLine2,
    segments,
    allVertices,
    maxDescFields,
  };
}

/**
 * Inspect GEOVIA Surpac .STR text and return summary metadata, preview rows, and sample coordinates
 */
export function inspectSurpacSTR(
  text: string,
  options?: {
    dataStartRow?: number;
    coordOrder?: STRCoordOrder;
  }
): STRInspection {
  const dataStartRow = options?.dataStartRow ?? 3;
  const coordOrder = options?.coordOrder ?? 'YXZ';

  const { headerLine1, headerLine2, segments, allVertices, maxDescFields } = extractSTRSegments(
    text,
    dataStartRow,
    coordOrder
  );

  const uniqueStringsSet = new Set<string>();
  let polygons = 0;
  let polylines = 0;
  let points = 0;

  for (const seg of segments) {
    uniqueStringsSet.add(seg.stringNo);
    if (seg.vertices.length === 1) {
      points++;
    } else if (seg.isClosed) {
      polygons++;
    } else {
      polylines++;
    }
  }

  const previewRows = allVertices.slice(0, 5).map((v) => ({
    lineNumber: v.lineNumber,
    stringNo: v.stringNo,
    y: v.y,
    x: v.x,
    z: v.z,
    descriptions: v.descriptions,
  }));

  // Sample up to 200 coordinates across the dataset for accurate CRS extent detection
  const sampleCoordinates: [number, number][] = [];
  const step = Math.max(1, Math.floor(allVertices.length / 200));
  for (let i = 0; i < allVertices.length; i += step) {
    sampleCoordinates.push([allVertices[i].x, allVertices[i].y]);
  }

  return {
    headerLine1,
    headerLine2,
    dataStartRow,
    coordOrder,
    totalVertices: allVertices.length,
    totalSegments: segments.length,
    uniqueStrings: Array.from(uniqueStringsSet),
    maxDescFields,
    detectedCounts: {
      polygons,
      polylines,
      points,
    },
    previewRows,
    sampleCoordinates,
  };
}

function parseMaybeNumber(val: string): string | number {
  const trimmed = val.trim();
  if (trimmed === '') return '';
  const num = Number(trimmed);
  return !isNaN(num) ? num : trimmed;
}

/**
 * Parse GEOVIA Surpac .STR file into SpatialLayer(s) supporting Points, Polylines, and Polygons.
 * Preserves full vertex precision and Z values without any geometric simplification.
 */
export async function parseSurpacSTR(
  text: string,
  fileName: string,
  options: {
    sourceCRS: CRS;
    geometryMode?: STRGeometryMode;
    separateByGeometryType?: boolean;
    dataStartRow?: number;
    coordOrder?: STRCoordOrder;
  }
): Promise<ParsedLayerOutput[]> {
  const {
    sourceCRS,
    geometryMode = 'auto',
    separateByGeometryType = true,
    dataStartRow = 3,
    coordOrder = 'YXZ',
  } = options;

  const { segments, maxDescFields } = extractSTRSegments(text, dataStartRow, coordOrder);

  if (segments.length === 0) {
    throw new Error(
      `No valid Surpac STR coordinate records were found starting at row ${dataStartRow}. Verify the file format (string#, Y, X, Z, D1...) and data start row.`
    );
  }

  const polygonFeatures: GeoJSON.Feature[] = [];
  const lineFeatures: GeoJSON.Feature[] = [];
  const pointFeatures: GeoJSON.Feature[] = [];

  const buildDescProps = (vertices: STRVertex[]): Record<string, any> => {
    const descProps: Record<string, any> = {};
    for (let d = 0; d < maxDescFields; d++) {
      let val = '';
      for (const v of vertices) {
        if (v.descriptions[d] !== undefined && v.descriptions[d] !== '') {
          val = v.descriptions[d];
          break;
        }
      }
      descProps[`D${d + 1}`] = parseMaybeNumber(val);
    }
    return descProps;
  };

  const buildZStats = (vertices: STRVertex[]) => {
    let minZ = Infinity;
    let maxZ = -Infinity;
    let sumZ = 0;
    for (const v of vertices) {
      if (v.z < minZ) minZ = v.z;
      if (v.z > maxZ) maxZ = v.z;
      sumZ += v.z;
    }
    const avgZ = vertices.length > 0 ? sumZ / vertices.length : 0;
    return {
      z_min: Number(minZ.toFixed(3)),
      z_max: Number(maxZ.toFixed(3)),
      z_avg: Number(avgZ.toFixed(3)),
    };
  };

  for (const seg of segments) {
    const stringNoVal = parseMaybeNumber(seg.stringNo);

    if (geometryMode === 'point') {
      seg.vertices.forEach((v, vIdx) => {
        const descProps: Record<string, any> = {};
        for (let d = 0; d < maxDescFields; d++) {
          descProps[`D${d + 1}`] = parseMaybeNumber(v.descriptions[d] ?? '');
        }
        pointFeatures.push({
          type: 'Feature',
          id: `str_pt_${seg.segmentIndex}_${vIdx}`,
          properties: {
            string_no: stringNoVal,
            segment_no: seg.segmentIndex,
            point_index: vIdx + 1,
            Y_orig: Number(v.y.toFixed(4)),
            X_orig: Number(v.x.toFixed(4)),
            Z: Number(v.z.toFixed(3)),
            ...descProps,
          },
          geometry: {
            type: 'Point',
            coordinates: [v.x, v.y, v.z],
          },
        });
      });
      continue;
    }

    if (geometryMode === 'polygon') {
      if (seg.vertices.length < 3) continue;
      const ring = seg.vertices.map((v) => [v.x, v.y, v.z]);
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (Math.abs(first[0] - last[0]) > 1e-6 || Math.abs(first[1] - last[1]) > 1e-6) {
        ring.push([first[0], first[1], first[2]]);
      }
      polygonFeatures.push({
        type: 'Feature',
        id: `str_poly_${seg.segmentIndex}`,
        properties: {
          string_no: stringNoVal,
          segment_no: seg.segmentIndex,
          vertex_count: seg.vertices.length,
          ...buildZStats(seg.vertices),
          ...buildDescProps(seg.vertices),
        },
        geometry: {
          type: 'Polygon',
          coordinates: [ring],
        },
      });
      continue;
    }

    if (geometryMode === 'polyline') {
      if (seg.vertices.length < 2) continue;
      lineFeatures.push({
        type: 'Feature',
        id: `str_line_${seg.segmentIndex}`,
        properties: {
          string_no: stringNoVal,
          segment_no: seg.segmentIndex,
          vertex_count: seg.vertices.length,
          is_closed: seg.isClosed,
          ...buildZStats(seg.vertices),
          ...buildDescProps(seg.vertices),
        },
        geometry: {
          type: 'LineString',
          coordinates: seg.vertices.map((v) => [v.x, v.y, v.z]),
        },
      });
      continue;
    }

    // Auto-detect mode:
    // - 1 vertex => Point
    // - Closed segment (>= 4 vertices, first == last) => Polygon
    // - Open segment (>= 2 vertices) => Polyline (LineString)
    if (seg.vertices.length === 1) {
      const v = seg.vertices[0];
      const descProps: Record<string, any> = {};
      for (let d = 0; d < maxDescFields; d++) {
        descProps[`D${d + 1}`] = parseMaybeNumber(v.descriptions[d] ?? '');
      }
      pointFeatures.push({
        type: 'Feature',
        id: `str_pt_${seg.segmentIndex}`,
        properties: {
          string_no: stringNoVal,
          segment_no: seg.segmentIndex,
          Y_orig: Number(v.y.toFixed(4)),
          X_orig: Number(v.x.toFixed(4)),
          Z: Number(v.z.toFixed(3)),
          ...descProps,
        },
        geometry: {
          type: 'Point',
          coordinates: [v.x, v.y, v.z],
        },
      });
    } else if (seg.isClosed) {
      const ring = seg.vertices.map((v) => [v.x, v.y, v.z]);
      polygonFeatures.push({
        type: 'Feature',
        id: `str_poly_${seg.segmentIndex}`,
        properties: {
          string_no: stringNoVal,
          segment_no: seg.segmentIndex,
          vertex_count: seg.vertices.length,
          ...buildZStats(seg.vertices),
          ...buildDescProps(seg.vertices),
        },
        geometry: {
          type: 'Polygon',
          coordinates: [ring],
        },
      });
    } else {
      lineFeatures.push({
        type: 'Feature',
        id: `str_line_${seg.segmentIndex}`,
        properties: {
          string_no: stringNoVal,
          segment_no: seg.segmentIndex,
          vertex_count: seg.vertices.length,
          is_closed: false,
          ...buildZStats(seg.vertices),
          ...buildDescProps(seg.vertices),
        },
        geometry: {
          type: 'LineString',
          coordinates: seg.vertices.map((v) => [v.x, v.y, v.z]),
        },
      });
    }
  }

  const totalFeatures = polygonFeatures.length + lineFeatures.length + pointFeatures.length;
  if (totalFeatures === 0) {
    throw new Error(
      `No features matched "${geometryMode}" geometry mode. Try switching to Auto-Detect or Points mode.`
    );
  }

  const baseName = fileName.replace(/\.[^/.]+$/, '');
  const results: ParsedLayerOutput[] = [];
  const activeCategories =
    (polygonFeatures.length > 0 ? 1 : 0) +
    (lineFeatures.length > 0 ? 1 : 0) +
    (pointFeatures.length > 0 ? 1 : 0);

  if (separateByGeometryType && activeCategories > 1) {
    if (polygonFeatures.length > 0) {
      const rawColl: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: polygonFeatures };
      const wgs84 = transformGeoJSON(rawColl, sourceCRS, 'EPSG:4326');
      results.push({
        layerData: {
          name: `${baseName} - Polygons`,
          originalFileName: fileName,
          format: 'str',
          sourceCRS,
          geojson: wgs84,
          featureCount: wgs84.features.length,
          geometryTypes: ['Polygon'],
          bounds: calculateBounds(wgs84),
          fields: extractFields(wgs84.features),
        },
        category: 'polygon',
      });
    }

    if (lineFeatures.length > 0) {
      const rawColl: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: lineFeatures };
      const wgs84 = transformGeoJSON(rawColl, sourceCRS, 'EPSG:4326');
      results.push({
        layerData: {
          name: `${baseName} - Polylines`,
          originalFileName: fileName,
          format: 'str',
          sourceCRS,
          geojson: wgs84,
          featureCount: wgs84.features.length,
          geometryTypes: ['LineString'],
          bounds: calculateBounds(wgs84),
          fields: extractFields(wgs84.features),
        },
        category: 'line',
      });
    }

    if (pointFeatures.length > 0) {
      const rawColl: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: pointFeatures };
      const wgs84 = transformGeoJSON(rawColl, sourceCRS, 'EPSG:4326');
      results.push({
        layerData: {
          name: `${baseName} - Points`,
          originalFileName: fileName,
          format: 'str',
          sourceCRS,
          geojson: wgs84,
          featureCount: wgs84.features.length,
          geometryTypes: ['Point'],
          bounds: calculateBounds(wgs84),
          fields: extractFields(wgs84.features),
        },
        category: 'point',
      });
    }
  } else {
    const allFeatures = [...polygonFeatures, ...lineFeatures, ...pointFeatures];
    const rawColl: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: allFeatures };
    const wgs84 = transformGeoJSON(rawColl, sourceCRS, 'EPSG:4326');
    const category: ParsedLayerOutput['category'] =
      activeCategories === 1
        ? polygonFeatures.length > 0
          ? 'polygon'
          : lineFeatures.length > 0
          ? 'line'
          : 'point'
        : 'mixed';

    results.push({
      layerData: {
        name: baseName,
        originalFileName: fileName,
        format: 'str',
        sourceCRS,
        geojson: wgs84,
        featureCount: wgs84.features.length,
        geometryTypes: detectGeometryTypes(wgs84.features),
        bounds: calculateBounds(wgs84),
        fields: extractFields(wgs84.features),
      },
      category,
    });
  }

  return results;
}


