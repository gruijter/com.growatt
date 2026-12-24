/*
Copyright 2025 - 2026, Robin de Gruijter (rmdegruijter@gmail.com)

This file is part of com.growatt.

com.growatt is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

com.growatt is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with com.growatt.  If not, see <http://www.gnu.org/licenses/>.
*/

'use strict';

/*
 * Register maps for Growatt inverters over Modbus TCP through a ShineWiLan-X2 dongle (Growatt's
 * whitepaper "Single Device Control via Growatt Modbus TCP", 2024-11: port 502, unit id = the
 * inverter's address, function codes 03 and 04, > 50 ms between requests).
 * - Growatt Inverter Modbus RTU Protocol V1.24 (holding 0-124, input 0-124, 1000-1124, 3000-3249)
 * - Growatt VPP Communication Protocol V2.03 (holding 30000: device type code, Table 3-1)
 * Not verified on hardware: every address and scale below is from these documents unless marked.
 *
 * Three register families (V1.20 "Register range for various types of inverter"):
 *  - tlx:     MIC/MIN TL-X, MIN TL-XH, MOD/MID TL3-XH: input 3000-3249
 *  - storage: SPH (input 0-124 inverter, 1000-1124 battery and grid); SPA has no PV, so only
 *             its battery and grid are read (family 'spa')
 *  - tl3:     MID/MAX/MOD/MAC TL3-X: input 0-124
 * Input registers sit at INPUT + address in the register map (lib/registers.js).
 */

const {
  u16, i16, u32, i32, str, scale, round, INPUT, blockKey, readBlock,
} = require('./registers');
const { solarTitle } = require('./solarTitles');
const { monotonic } = require('./deviceHelpers');
const { showTargetPowerMode, targetPowerMode } = require('./modbusOverride');
const { calcSolarAC, inverterEfficiency } = require('./growattMap');
const {
  adoptCounter, batteryDecoders, changeSide, solarDecoders,
} = require('./batteryAC');
const { batteryTitles, DC_BATTERY_CAPABILITIES } = require('./batteryTitles');

const I = INPUT;

/** Device type code (VPP V2.03 Table 3-1) -> register family and model name. */
const MODELS = {
  3501: ['storage', 'SPH 3000-6000TL BL'],
  3502: ['storage', 'SPH 3000-6000TL BL-UP'],
  3503: ['storage', 'SPH 3000-6000TL HU'],
  3504: ['storage', 'SPH 3000-6000TL HUB'],
  3601: ['storage', 'SPH 4-10KTL3 BH-UP'],
  3701: ['spa', 'SPA 1000-3000TL BL'],
  3715: ['spa', 'SPA 3000-6000TL AU'],
  3716: ['spa', 'SPA 3000-6000TL AUB'],
  3725: ['spa', 'SPA 4-10KTL3 BH-UP'],
  3735: ['spa', 'SPA 3000TL BL-UP'],
  5100: ['tlx', 'MIN TL-XH'],
  5200: ['tlx', 'MIC/MIN TL-X'],
  5201: ['tlx', 'MIN 7-10KTL-X'],
  // assumed to use the TL-XH map, as the MIN TL-XH (not verified)
  5400: ['tlx', 'MOD/MID TL3-XH'],
  // family unknown: taken from the input range
  5401: [null, 'MOD/MID TL3-HU'],
  5000: ['tl3', 'MAX 50-100KTL3'],
  5001: ['tl3', 'MID TL3-X'],
  5002: ['tl3', 'MOD TL3-X'],
  5003: ['tl3', 'MAC TL3-X'],
  5500: ['tl3', 'MAX TL3-X HV'],
  5501: ['tl3', 'MAX TL3-X'],
  5502: ['tl3', 'MAX 320-350KTL3-X'],
  // own register maps, not supported here
  5600: ['other', 'WIT/WIS'],
  5601: ['other', 'WIT 29.9-50K-XHU'],
  5800: ['other', 'WIS 210K'],
  5801: ['other', 'WIS 215K-AM'],
};

/**
 * The device type code: VPP holding 30000 on firmware with the VPP protocol, else holding 43
 * (Protocol_II "DTC"; whether it carries the same codes is not verified).
 */
const dtcOf = (regs) => [u16(regs, 30000), u16(regs, 43)].find((code) => MODELS[code]) ?? (u16(regs, 30000) || u16(regs, 43));

/**
 * The register family: from the device type code, else from the input range that answered.
 * undefined while neither is known.
 */
const familyOf = (regs) => {
  const known = MODELS[dtcOf(regs)];
  if (known?.[0]) return known[0];
  if (regs.has(I + 3000)) return 'tlx';
  if (regs.has(I + 1000)) return 'storage';
  if (regs.has(I + 0)) return 'tl3';
  return undefined;
};

const family = (device) => device.detected.family;

/** WIT/WIS: their own register maps, which these addresses do not describe. */
const unsupportedModel = (regs) => MODELS[dtcOf(regs)]?.[0] === 'other';

// --- identity -----------------------------------------------------------------------------

const IDENTITY = [
  { start: 0, count: 125 }, // firmware, serial number, device type code, trackers and phases, rated power
  { start: 30000, count: 16, optional: true }, // VPP device type code and serial number
  { start: 3001, count: 15, optional: true }, // TL-X/TL-XH serial number (V1.39)
];

/** Holding 23-27; a MOD TL3-HU (DTC 5401) left it empty and fill 3001 (and per VPP V2.03 30001). */
const serialOf = (regs) => str(regs, 23, 5) || str(regs, 30001, 15) || str(regs, 3001, 15);

/** Holding 12-14, documented as ASCII; a MIN TL-XH sends 14 as a number ("ZAba" + 29, the cloud's "ZAba-0029"). */
const controlFirmware = (regs) => {
  const last = u16(regs, 14);
  if (!last || (last >> 8) >= 0x20) return str(regs, 12, 3);
  const text = str(regs, 12, 2);
  return text && `${text}-${String(last).padStart(4, '0')}`;
};

const identity = (regs) => {
  const dtc = dtcOf(regs);
  const serialNumber = serialOf(regs);
  return {
    model: MODELS[dtc] ? MODELS[dtc][1] : (dtc && `DTC ${dtc}`) || undefined,
    serialNumber,
    unitSerial: serialNumber,
    manufacturer: 'Growatt',
    firmware: [str(regs, 9, 3), controlFirmware(regs)].filter(Boolean).join(' / ') || undefined,
  };
};

/** Holding 44: tracker count in the high byte, phase count in the low byte (0x0203: 2 MPPT, 3 phases). */
const trackers = (regs) => {
  const tp = u16(regs, 44);
  if (tp === undefined) return {};
  const strings = tp >> 8;
  const phases = tp & 0xff;
  return {
    ...(strings >= 1 && strings <= 16 ? { strings } : {}),
    ...([1, 3].includes(phases) ? { phases } : {}),
  };
};

/** Holding 6-7, Pmax in 0.1 VA. */
const ratedPowerOf = (regs) => {
  const rated = round(scale(u32(regs, 6), 10), 0);
  return rated > 0 ? rated : undefined;
};

// --- shared readings ----------------------------------------------------------------------

/** A u32 power or energy register in 0.1 units. */
const tenths = (regs, address, decimals = 1) => round(scale(u32(regs, address), 10), decimals);

/** 1 W / 0.1 kWh registers per family: [tlx, storage and tl3] input addresses. */
const at = (device, tlx, other) => (family(device) === 'tlx' ? I + tlx : I + other);

/** Battery power in W per direction; undefined where the family has no battery registers. */
const batteryPower = (regs, device) => {
  if (family(device) === 'tlx') return { charge: tenths(regs, I + 3180, 0), discharge: tenths(regs, I + 3178, 0) };
  if (['storage', 'spa'].includes(family(device))) return { charge: tenths(regs, I + 1011, 0), discharge: tenths(regs, I + 1009, 0) };
  return { charge: undefined, discharge: undefined };
};

/** AC power in W, < 0 while charging from the grid (the cloud's `pac` on 4 MIN hybrids); the documents give no sign. */
const acPower = (regs, device) => round(scale(i32(regs, at(device, 3023, 35)), 10), 0);

/** Inverter readings in the field names growattMap's helpers use. */
const inverterData = (regs, device) => {
  const { charge, discharge } = device.detected.hasBattery ? batteryPower(regs, device) : {};
  return {
    ppv: tenths(regs, at(device, 3001, 1), 0),
    pac: acPower(regs, device),
    pcharge1: charge,
    pdischarge1: discharge,
  };
};

const settingsOf = (device) => ({ nominalPower: device.detected.ratedPower });

/**
 * DC -> AC efficiency in percent, null while no AC is produced (at night). Undefined while
 * producing keeps the last value: too little DC to tell, or sampling skew (battery power is
 * read a block later than PV and AC).
 */
const efficiency = (regs, device) => {
  const data = inverterData(regs, device);
  if (data.pac === undefined || data.ppv === undefined) return undefined;
  if (!(data.pac > 0)) return null;
  return round(inverterEfficiency(data, settingsOf(device)), 1);
};

/** Solar power on the AC side: AC output without a battery, else growattMap's calcSolarAC. */
const solarPower = (regs, device) => {
  const data = inverterData(regs, device);
  if (data.pac === undefined) return undefined;
  if (!device.detected.hasBattery) return Math.max(0, data.pac); // < 0: own use at dusk
  if (data.pcharge1 === undefined || data.pdischarge1 === undefined) return undefined;
  const pct = inverterEfficiency(data, settingsOf(device));
  return round(calcSolarAC(data.pac, data.pcharge1, data.pdischarge1, pct, data.ppv), 0);
};

/*
 * The solar energy counter to read, as the cloud inverter (growattMap): without a battery the AC
 * counter is the solar yield; with one it also counts discharge, so the DC counter, converted to AC.
 * Decided once (detect() keeps `solarSide`); undefined before the first detection.
 */
const solarSide = (detected) => {
  if (detected.solarSide) return detected.solarSide;
  if (detected.hasBattery === false) return 'ac';
  if (detected.hasBattery === true) return 'dc';
  return undefined;
};

/** The families whose AC power is signed; elsewhere the battery shows its DC side. */
const batterySide = (detected) => (detected.family === 'tlx' ? 'ac' : 'dc');

/** Solar energy shown on DC: with a battery that has no AC figure, so the two stay comparable. */
const solarOnDC = (detected) => solarSide(detected) === 'dc' && batterySide(detected) === 'dc';

/** Today's PV energy: tlx has a total, the others count per string (Epv1-4 today, 0.1 kWh). */
const pvToday = (regs, device) => {
  if (family(device) === 'tlx') return tenths(regs, I + 3083, 2);
  const strings = Math.min(device.detected.strings || 4, 4);
  const values = Array.from({ length: strings }, (_, n) => u32(regs, I + 59 + 4 * n));
  if (values.some((value) => value === undefined)) return undefined;
  return round(scale(values.reduce((sum, value) => sum + value, 0), 10), 2);
};

const solarEnergy = solarDecoders({
  side: (device) => solarSide(device.detected),
  total: {
    ac: (regs, device) => tenths(regs, at(device, 3051, 55), 2),
    dc: (regs, device) => tenths(regs, at(device, 3053, 91), 2),
  },
  today: { ac: (regs, device) => tenths(regs, at(device, 3049, 53), 2), dc: pvToday },
  power: (regs, device) => ({ ac: solarPower(regs, device), dc: inverterData(regs, device).ppv }),
});

/** Lifetime solar energy: AC, or the DC counter as it is (solarOnDC). */
const solarEnergyTotal = async (regs, device) => {
  if (!solarOnDC(device.detected)) return solarEnergy.meter_power(regs, device);
  const reading = tenths(regs, at(device, 3053, 91), 2);
  if (reading === undefined) return undefined;
  const before = device.getStoreValue('meter_powerSide');
  if (await changeSide(device, 'meter_power', 'dc') && before === 'ac' && reading > 0) await adoptCounter(device, 'meter_power', reading);
  return monotonic(device, 'meter_power', reading);
};

const solarEnergyToday = (regs, device) => (solarOnDC(device.detected)
  ? pvToday(regs, device) : solarEnergy['meter_power.today'](regs, device));

/** A lifetime counter (0.1 kWh) that never falls, for Homey Energy. */
const counter = (name, tlx, other) => async (regs, device) => {
  const value = tenths(regs, at(device, tlx, other), 2);
  if (value === undefined) return undefined;
  return monotonic(device, name, value);
};

/** Status 3 is fault: low byte of input 3000 (tlx), input 0 (tl3, storage). */
const inFault = (regs, device) => {
  const status = u16(regs, at(device, 3000, 0));
  if (status === undefined) return undefined;
  return (family(device) === 'tlx' ? status & 0xff : status) === 3;
};

/** Grid phase `n` (1-3): voltage and current in 0.1 V / 0.1 A. */
const phaseVoltage = (n) => (regs, device) => round(scale(u16(regs, at(device, 3026, 38) + 4 * (n - 1)), 10), 1);
const phaseCurrent = (n) => (regs, device) => round(scale(u16(regs, at(device, 3027, 39) + 4 * (n - 1)), 10), 1);

/** PV string `n` (1-4): voltage, current (0.1) and power (u32, 0.1 W), four registers apart. */
const pvVoltage = (n) => (regs, device) => round(scale(u16(regs, at(device, 3003, 3) + 4 * (n - 1)), 10), 1);
const pvCurrent = (n) => (regs, device) => round(scale(u16(regs, at(device, 3004, 4) + 4 * (n - 1)), 10), 1);
const pvPower = (n) => (regs, device) => tenths(regs, at(device, 3005, 5) + 4 * (n - 1), 0);

const PV_STRINGS = 4;
const pvStringCapabilities = (n) => [`measure_power.pv${n}`, `measure_voltage.pv${n}`, `measure_current.pv${n}`];
const pvStrings = () => Object.fromEntries(Array.from({ length: PV_STRINGS }, (_, i) => i + 1).flatMap((n) => [
  [`measure_power.pv${n}`, pvPower(n)],
  [`measure_voltage.pv${n}`, pvVoltage(n)],
  [`measure_current.pv${n}`, pvCurrent(n)],
]));

// --- detection ----------------------------------------------------------------------------

/** Any value above 0; undefined when none was read. */
const anyAboveZero = (values) => {
  if (values.every((value) => value === undefined)) return undefined;
  return values.some((value) => value > 0);
};

/** A battery is connected or ever was (lifetime counters), so an idle or offline one still counts. */
const hasBattery = (regs, fam) => {
  // BDC connect state, total discharge and charge
  if (fam === 'tlx') return anyAboveZero([u16(regs, I + 3118), u32(regs, I + 3127), u32(regs, I + 3131)]);
  // SoC, total discharge and charge
  if (['storage', 'spa'].includes(fam)) return anyAboveZero([u16(regs, I + 1014), u32(regs, I + 1054), u32(regs, I + 1058)]);
  if (fam === 'tl3') return false;
  return undefined;
};

/** A grid meter or CT: it measured grid power or energy at some point. */
const hasMeter = (regs, fam) => {
  // power to user and to grid, energy to user and to grid
  if (fam === 'tlx') return anyAboveZero([u32(regs, I + 3041), u32(regs, I + 3043), u32(regs, I + 3069), u32(regs, I + 3073)]);
  if (['storage', 'spa'].includes(fam)) return anyAboveZero([u32(regs, I + 1021), u32(regs, I + 1029), u32(regs, I + 1046), u32(regs, I + 1050)]);
  if (fam === 'tl3') return false;
  return undefined;
};

// read once per (re)start; a range the model lacks is refused, or left out after a timeout
const DETECT_BLOCKS = [
  ...IDENTITY,
  {
    start: 3000, count: 125, input: true, optional: true,
  },
  {
    start: 3125, count: 125, input: true, optional: true,
  },
  {
    start: 0, count: 125, input: true, optional: true,
  },
  {
    start: 1000, count: 125, input: true, optional: true,
  },
  // VPP protocol version, control and data (VPP V2.03): whether VPP control is available
  { start: 30099, count: 1, optional: true },
  { start: 30100, count: 10, optional: true },
  // VPP export limitation: enable, rate, failure rate and time, slope, protection mode
  { start: 30200, count: 9, optional: true },
  // AC charge power limit, remote power the inverter applies
  {
    start: 30215, count: 1, optional: true, diagnostics: true,
  },
  {
    start: 30474, count: 1, optional: true, diagnostics: true,
  },
  {
    start: 31000, count: 20, input: true, optional: true,
  },
  // battery power, maximum allowable charge and discharge power
  {
    start: 31200, count: 14, input: true, optional: true, diagnostics: true,
  },
  // TL-X/TL-XH battery settings: power rates, stop SoCs, priority time slots
  { start: 3000, count: 125, optional: true },
];

/** Whether a holding block answered: true when read, false when refused, undefined when unknown. */
const answered = (regs, refused, block) => {
  if (regs.has(block.start)) return true;
  return refused?.has(blockKey(block)) ? false : undefined;
};

const VPP_VERSION = 30099;
const VPP_CLOCK_YEAR = 30104;

/** VPP control (30100 and up): true, false, or undefined when not read. */
const vppControlOf = (regs, refused) => {
  const version = u16(regs, VPP_VERSION);
  // MIN TL-XH on ALBA18010122 reports version 0 although VPP is live there: its clock (30104) runs
  if (version === undefined) return answered(regs, refused, { start: VPP_VERSION });
  if (version >= 200) return true;
  const year = u16(regs, VPP_CLOCK_YEAR);
  if (year === undefined) return answered(regs, refused, { start: 30100 }) === false ? false : undefined;
  return year > 0;
};

/** A fact not read is left out, so its stored verdict stands (ModbusDevice.runDetection). */
const detect = (regs, previous = {}, base = 0, refused = undefined) => {
  const fam = familyOf(regs) || previous.family;
  const dtc = dtcOf(regs);
  const ratedPower = ratedPowerOf(regs);
  const detected = {
    ...(fam ? { family: fam } : {}),
    ...(dtc ? { dtc } : {}),
    ...trackers(regs),
    ...(ratedPower ? { ratedPower } : {}),
  };
  const battery = hasBattery(regs, fam);
  if (battery !== undefined) detected.hasBattery = battery;
  const meter = hasMeter(regs, fam);
  if (meter !== undefined) detected.hasMeter = meter;
  const vppControl = vppControlOf(regs, refused);
  if (vppControl !== undefined) detected.vppControl = vppControl;
  // kept: a battery added later changes the side only through a repair
  const side = previous.solarSide || solarSide({ ...previous, ...detected });
  return { ...detected, ...(side ? { solarSide: side } : {}) };
};

const common = {
  port: 502,
  unitId: 1,
  usesUnitId: true, // the inverter's Modbus address, 1 unless changed on the inverter
  readGapMs: 100,
  // the X2 misses a request every few minutes on every site (cloud traffic, not verified)
  timeoutRetries: 1,
  pollInterval: 10,
  identity,
  detectBlocks: () => DETECT_BLOCKS,
  detect,
};

// --- inverter -----------------------------------------------------------------------------

const AC_INVERTER_CAPABILITIES = ['measure_power.ac_inverter', 'meter_power.ac_inverter'];

/**
 * Holding 3: active power rate in %, 255 = not limited. Back to its initial value at power-on
 * unless holding 2 is set (V1.39), so reapply writes it again after the inverter restarted.
 * "Not limited" is written as 100: a MIN TL-XH refuses 255 (exception 0x01) and starts at 100.
 */
const ACTIVE_POWER_RATE = 3;
const NO_LIMIT = 100;

/** The limit this app set in %, null when not limited. */
const heldLimit = (device) => {
  const wanted = device.getStoreValue('powerLimit');
  return typeof wanted === 'number' && wanted < 100 ? wanted : null;
};

// --- stored settings ----------------------------------------------------------------------

/*
 * Settings the inverter keeps in EEPROM ("High frequency writing is not supported", VPP doc): only
 * a change is written, and at most STORED_DAILY_WRITES times a day per device.
 */
const STORED_DAILY_WRITES = 24;
const DAY_MS = 24 * 60 * 60 * 1000;

const readRegisters = async (client, block) => readBlock(new Map(), client, block);

/** Write sessions in the last 24 h. */
const recentWrites = (device) => (device.getStoreValue('storedWrites') || []).filter((at) => Date.now() - at < DAY_MS);

const countWrite = (device) => device.setStoreValue('storedWrites', [...recentWrites(device), Date.now()]);

const writeLimitReached = (device) => recentWrites(device).length >= STORED_DAILY_WRITES;

const writeLimitError = (device, key = 'errors.writeLimit') => Object.assign(
  Error(device.homey.__(key, { count: STORED_DAILY_WRITES })),
  { refusal: true },
);

// --- VPP control authority ----------------------------------------------------------------

const VPP_AUTHORITY = 30100;
const VPP_AUTHORITY_BLOCK = { start: VPP_AUTHORITY, count: 1, optional: true };

/*
 * 30100 enables VPP control for the battery (remote power) and the inverter (export limitation)
 * alike, so it stays 1 while either needs it: holders per server in the app settings.
 */
const HOLDERS_KEY = 'vppAuthorityHolders';

const authorityHolders = (device, client) => (device.homey.settings.get(HOLDERS_KEY) || {})[client.id] || [];

/** Record whether `holder` needs 30100; returns the other holders. */
const setHolder = (device, client, holder, holds) => {
  const current = authorityHolders(device, client);
  const others = current.filter((h) => h !== holder);
  if (current.includes(holder) === holds) return others;
  const all = { ...(device.homey.settings.get(HOLDERS_KEY) || {}) };
  if (holds) all[client.id] = [...others, holder];
  else if (others.length) all[client.id] = others;
  else delete all[client.id];
  device.homey.settings.set(HOLDERS_KEY, all);
  return others;
};

const takeAuthority = async (client, device, holder) => {
  setHolder(device, client, holder, true);
  const authority = u16(await readRegisters(client, VPP_AUTHORITY_BLOCK), VPP_AUTHORITY);
  if (authority !== 1) await client.writeRegister(VPP_AUTHORITY, 1);
};

/** The unit was replaced: its record is kept per address, which the new one may have too. */
const forgetHolder = (device, holder) => {
  if (device.client) setHolder(device, device.client, holder, false);
};

/** Back to 0 only when no other part of this app needs it. */
const releaseAuthority = async (client, device, holder) => {
  const others = setHolder(device, client, holder, false);
  if (others.length) device.log(`VPP control authority kept for ${others.join(', ')}`);
  else await client.writeRegister(VPP_AUTHORITY, 0);
};

/**
 * Holding 122: export limitation off (0) or by its meter (1 RS485, 2 RS232, 3 CT); holding 123:
 * the limit in 0.1 % of the rated power (Protocol_II V1.39 first group). It needs that meter, so
 * this route is offered only when 122 is on; it is set in the inverter (ShinePhone), not here.
 */
const EXPORT_LIMIT_MODE = 122;
const EXPORT_LIMIT_RATE = 123;

/*
 * VPP V2.03 export limitation, with a meter: 30200 enable, 30201 limit (% of the rated power,
 * > 0 export), 30202 limit while the meter fails, 30208 protection mode (0: trips above the
 * limit, 2: reduces power). All stored. 30202 and 30208 are put back when the limit is lifted.
 */
const VPP_EXPORT = 30200;
const VPP_EXPORT_RATE = 30201;
const VPP_EXPORT_FAIL_RATE = 30202;
const VPP_EXPORT_PROTECTION = 30208;
const PROTECTION_SOFTWARE = 2;
const VPP_EXPORT_BLOCK = { start: VPP_EXPORT, count: 9 };

/** 'vpp', 'meter' (122/123) or null: how this inverter limits its export. */
const exportRoute = (detected) => {
  if (!(detected.ratedPower > 0)) return null;
  if (detected.vppControl && detected.hasMeter) return 'vpp';
  return detected.exportLimitMode > 0 ? 'meter' : null;
};

/**
 * Status: tlx input 3000 low byte (0 standby, 1 on-grid, 2 off-grid, 3 fault, 4 flash), others
 * input 0 (0 waiting, 1 normal, 3 fault). Ids as com.foxess's running_state.
 */
const TLX_STATES = {
  0: 'standby', 1: 'on_grid', 2: 'off_grid', 3: 'fault', 4: 'upgrading',
};
const OTHER_STATES = { 0: 'waiting', 1: 'on_grid', 3: 'fault' };
const runningState = (regs, device) => {
  const status = u16(regs, at(device, 3000, 0));
  if (status === undefined) return undefined;
  const state = family(device) === 'tlx' ? TLX_STATES[status & 0xff] : OTHER_STATES[status];
  return state || 'unknown';
};

/** Derating for temperature: tlx 3086 (V1.39 Table 1: 6, 10, 11), others 104 (5 Tboost, 6 Tinv). */
const overTemperature = (regs, device) => {
  const mode = u16(regs, at(device, 3086, 104));
  if (mode === undefined) return undefined;
  return (family(device) === 'tlx' ? [6, 10, 11] : [5, 6]).includes(mode);
};

/** Fault and warning main codes (tlx 3105/3106, others 105/112), as the inverter shows them. */
const activeFaults = (regs, device) => {
  const fault = u16(regs, at(device, 3105, 105));
  const warning = u16(regs, at(device, 3106, 112));
  if (fault === undefined && warning === undefined) return undefined;
  const texts = [];
  if (fault) texts.push(device.homey.__('inverterFaults.fault', { code: fault }));
  if (warning) texts.push(device.homey.__('inverterFaults.warning', { code: warning }));
  return texts.length ? texts.join(', ') : null;
};

/** export_limit in W: VPP 30200/30201 (off is the rated power), else 123 (0.1 % of the rated power). */
const exportLimit = (regs, device) => {
  const rated = device.detected.ratedPower;
  if (!(rated > 0)) return undefined;
  if (exportRoute(device.detected) === 'vpp') {
    const enabled = u16(regs, VPP_EXPORT);
    const pct = i16(regs, VPP_EXPORT_RATE);
    if (enabled === undefined || pct === undefined) return undefined;
    return enabled === 1 ? Math.round((Math.max(0, Math.min(pct, 100)) / 100) * rated) : rated;
  }
  const rate = i16(regs, EXPORT_LIMIT_RATE);
  if (rate === undefined) return undefined;
  return Math.round((Math.max(0, Math.min(rate, 1000)) / 1000) * rated);
};

const VPP_EXPORT_KEPT = [VPP_EXPORT, VPP_EXPORT_RATE, VPP_EXPORT_FAIL_RATE, VPP_EXPORT_PROTECTION];

/**
 * Below the rated power: limit in whole % with software protection; at the rated power: the
 * user's own 30200-30208 back (a limit set by the installer or the cloud stays).
 */
const writeVppExport = async (client, device, watts) => {
  const rated = device.detected.ratedPower;
  const pct = Math.round(Math.max(0, Math.min(1, Number(watts) / rated)) * 100);
  const on = pct < 100;
  let original = device.getStoreValue('exportOriginal');
  if (!on && !original) return;
  const regs = await readRegisters(client, VPP_EXPORT_BLOCK);
  if (on && !original) original = Object.fromEntries(VPP_EXPORT_KEPT.map((register) => [register, i16(regs, register)]));
  const back = (register, fallback) => (Number.isInteger(original[register]) ? original[register] : fallback);
  // protection mode before enabling; enabling off first, the user's own enable last
  const wanted = on
    ? [[VPP_EXPORT_PROTECTION, PROTECTION_SOFTWARE], [VPP_EXPORT_FAIL_RATE, pct], [VPP_EXPORT_RATE, pct], [VPP_EXPORT, 1]]
    : [[VPP_EXPORT, 0], [VPP_EXPORT_RATE, back(VPP_EXPORT_RATE)], [VPP_EXPORT_FAIL_RATE, back(VPP_EXPORT_FAIL_RATE)],
      [VPP_EXPORT_PROTECTION, back(VPP_EXPORT_PROTECTION)], [VPP_EXPORT, back(VPP_EXPORT, 0)]];
  const state = new Map(VPP_EXPORT_KEPT.map((register) => [register, i16(regs, register)]));
  const writes = wanted.filter(([register, value]) => {
    if (!Number.isInteger(value) || state.get(register) === value) return false;
    state.set(register, value);
    return true;
  });
  if (writes.length && writeLimitReached(device)) throw writeLimitError(device, 'errors.writeLimitExport');
  if (on) await takeAuthority(client, device, 'export');
  for (const [register, value] of writes) await client.writeRegister(register, value & 0xffff); // eslint-disable-line no-await-in-loop
  if (writes.length) await countWrite(device);
  if (on) {
    await device.setStoreValue('exportOriginal', original);
    device.log(`VPP export limit ${pct} % of ${rated} W`);
  } else {
    await device.setStoreValue('exportOriginal', null);
    if (authorityHolders(device, client).includes('export')) await releaseAuthority(client, device, 'export');
    device.log('VPP export limit off');
  }
};

const inverter = {
  ...common,
  identityBlocks: () => IDENTITY,
  detect: (regs, previous, base, refused) => {
    const detected = detect(regs, previous, base, refused);
    const mode = u16(regs, EXPORT_LIMIT_MODE);
    return mode === undefined ? detected : { ...detected, exportLimitMode: mode };
  },
  pairable: (regs) => Boolean(serialOf(regs)) && !unsupportedModel(regs) && MODELS[dtcOf(regs)]?.[0] !== 'spa',
  blocks: (base, detected) => {
    // up to the fault and warning codes (3106 / 112); battery power only, the battery device reads the rest
    const blocks = [{ start: 0, count: 8 }]; // on/off, active power rate, rated power
    const route = exportRoute(detected);
    if (route === 'vpp') blocks.push({ ...VPP_EXPORT_BLOCK, everyMs: 60 * 1000 });
    else if (route === 'meter') blocks.push({ start: EXPORT_LIMIT_MODE, count: 2 });
    if (detected.family === 'tlx') {
      blocks.push({ start: 3000, count: 107, input: true });
      if (detected.hasBattery) blocks.push({ start: 3178, count: 4, input: true });
    }
    if (['storage', 'tl3'].includes(detected.family)) blocks.push({ start: 0, count: 113, input: true });
    if (detected.family === 'storage' && detected.hasBattery) blocks.push({ start: 1009, count: 4, input: true });
    return blocks;
  },
  capabilities: {
    measure_power: solarPower,
    target_power: (regs, device) => {
      const rate = u16(regs, ACTIVE_POWER_RATE);
      const rated = device.detected.ratedPower;
      if (rate === undefined || !(rated > 0)) return undefined;
      return Math.round((Math.min(rate, 100) / 100) * rated);
    },
    export_limit: exportLimit,
    'measure_power.dc_solar': (regs, device) => inverterData(regs, device).ppv,
    'measure_power.ac_inverter': (regs, device) => inverterData(regs, device).pac,
    measure_efficiency: efficiency,
    meter_power: solarEnergyTotal,
    'meter_power.today': solarEnergyToday,
    'meter_power.dc_solar': solarEnergy['meter_power.dc_solar'],
    // includes battery discharge
    'meter_power.ac_inverter': (regs, device) => tenths(regs, at(device, 3051, 55), 2),
    measure_temperature: (regs, device) => round(scale(i16(regs, at(device, 3093, 93)), 10), 1),
    'measure_voltage.1': phaseVoltage(1),
    'measure_voltage.2': phaseVoltage(2),
    'measure_voltage.3': phaseVoltage(3),
    'measure_current.1': phaseCurrent(1),
    'measure_current.2': phaseCurrent(2),
    'measure_current.3': phaseCurrent(3),
    measure_frequency: (regs, device) => round(scale(u16(regs, at(device, 3025, 37)), 100), 2),
    ...pvStrings(),
    running_state: runningState,
    alarm_problem: inFault,
    alarm_heat: overTemperature,
    active_faults: activeFaults,
  },

  capabilityOptions: (detected) => {
    const options = {};
    const side = solarSide(detected);
    const shown = solarOnDC(detected) ? 'dc' : 'ac';
    if (side) for (const cap of ['meter_power', 'meter_power.today']) options[cap] = { title: solarTitle(cap, shown) };
    if (detected.ratedPower > 0) {
      const limits = { min: 0, max: detected.ratedPower, step: Math.max(1, Math.round(detected.ratedPower / 100)) };
      Object.assign(options, { target_power: limits, export_limit: limits });
    }
    return options;
  },

  controls: [
    {
      capabilities: ['target_power'],
      // whole percents of the rated power; 100 % is written as "not limited"
      write: async ({ client, device, values }) => {
        const rated = device.detected.ratedPower;
        if (!(rated > 0)) throw Error(device.homey.__('errors.notSupported'));
        const pct = Math.round(Math.max(0, Math.min(1, Number(values.target_power) / rated)) * 100);
        await client.writeRegister(ACTIVE_POWER_RATE, pct >= 100 ? NO_LIMIT : pct);
        await device.setStoreValue('powerLimit', pct);
      },
      reapply: async ({ client, device, regs }) => {
        const wanted = heldLimit(device);
        const current = u16(regs, ACTIVE_POWER_RATE);
        if (wanted === null || current === undefined || current === wanted) return;
        device.log(`active power rate is ${current}, writing ${wanted} % again`);
        await client.writeRegister(ACTIVE_POWER_RATE, wanted);
      },
      // on delete only: after an app restart reapply writes the limit again
      release: async ({ client, device, deleted }) => {
        if (deleted && heldLimit(device) !== null) await client.writeRegister(ACTIVE_POWER_RATE, NO_LIMIT);
      },
    },
    {
      capabilities: ['export_limit'],
      rereads: [VPP_EXPORT_BLOCK],
      // stored in the inverter: only a change is written, and at most STORED_DAILY_WRITES a day
      write: async ({ client, device, values }) => {
        if (exportRoute(device.detected) === 'vpp') {
          await writeVppExport(client, device, values.export_limit);
          return;
        }
        const rated = device.detected.ratedPower;
        const regs = await readRegisters(client, { start: EXPORT_LIMIT_MODE, count: 2 });
        if (!u16(regs, EXPORT_LIMIT_MODE)) throw Object.assign(Error(device.homey.__('errors.exportLimitOff')), { refusal: true });
        const rate = Math.round(Math.max(0, Math.min(1, Number(values.export_limit) / rated)) * 1000);
        if (u16(regs, EXPORT_LIMIT_RATE) === rate) return;
        if (writeLimitReached(device)) throw writeLimitError(device, 'errors.writeLimitExport');
        await client.writeRegister(EXPORT_LIMIT_RATE, rate);
        await countWrite(device);
        device.log(`export limit ${rate / 10} % of ${rated} W`);
      },
      // on delete only: the limit is the user's standing setting while the app is stopped
      release: async ({ client, device, deleted }) => {
        if (deleted && device.getStoreValue('exportOriginal')) await writeVppExport(client, device, device.detected.ratedPower);
      },
    },
  ],

  // what this app wrote or kept of one inverter: not for its replacement
  unitStore: ['powerLimit', 'exportOriginal', 'storedWrites'],
  forgetUnit: (device) => forgetHolder(device, 'export'),

  // off for the night when it stops answering at (next to) 0 W: ModbusDevice.asleep
  sleeps: true,
  // a PV-only inverter takes the X2 on its USB port with it (not verified)
  unreachable: (device) => ({ running_state: family(device) === 'tlx' ? 'standby' : 'waiting' }),

  unsupported: (detected) => {
    const drop = [];
    if (!detected.hasBattery) drop.push(...AC_INVERTER_CAPABILITIES);
    // only next to an AC value calculated from it
    if (solarSide(detected) !== 'dc' || solarOnDC(detected)) drop.push('meter_power.dc_solar');
    if (!(detected.ratedPower > 0)) drop.push('target_power');
    if (!exportRoute(detected)) drop.push('export_limit');
    const strings = Number.isInteger(detected.strings) ? detected.strings : PV_STRINGS;
    for (let n = strings + 1; n <= PV_STRINGS; n += 1) drop.push(...pvStringCapabilities(n));
    if (detected.phases === 1) drop.push('measure_voltage.2', 'measure_voltage.3', 'measure_current.2', 'measure_current.3');
    return drop;
  },
};

// --- battery ------------------------------------------------------------------------------

/** Below this, charge or discharge power counts as idle. */
const BATTERY_IDLE_BAND_W = 10;

const batteryNet = (regs, device) => {
  const { charge, discharge } = batteryPower(regs, device);
  if (charge === undefined || discharge === undefined) return undefined;
  return charge - discharge;
};

// --- battery control ----------------------------------------------------------------------

/*
 * Two routes, both as the Sungrow and FoxESS battery drivers (target_power, target_power_mode):
 * - VPP (VPP V2.03 §2.1, Appendix 3.3.3), on firmware that answers 30099: control authority 30100
 *   (stored, so written only when taking or handing back control), remote power 30407-30409 ("Not
 *   storage", so a setpoint every few seconds is fine). 30408 is a run time in minutes, kept alive,
 *   so the inverter falls back to its own mode when Homey stops. Field report (0xAHA PR #460): 30100
 *   left at 1 with 30407 = 0 keeps a MIN TL-XH in standby, so leaving clears both. Not verified here.
 * - TL-XH without VPP (Protocol_II V1.39 holding 3036-3059): time period 1 for the whole day with
 *   the priority, and the charge (3047) or discharge (3036) power rate. These are stored in EEPROM
 *   ("High frequency writing is not supported", VPP doc), so a setpoint is rounded to 10 %, only
 *   registers that differ are written, at most every LEGACY_INTERVAL_MS (the latest wish waits), at
 *   most STORED_DAILY_WRITES times a day. The user's own settings are kept and written back on
 *   self-consumption or when the device is deleted.
 */
const REMOTE_ENABLE = 30407;
const VPP_AC_CHARGE = 30410;
const VPP_RUN_MINUTES = 5;
const VPP_KEEP_ALIVE_S = 60;
// 30404 charge stop SoC, 30405 on-grid discharge stop SoC (stored), 30407 enable, 30408 run time,
// 30409 power (-100..100 %, > 0 charging), 30410 charging from the grid (stored)
const VPP_BATTERY_BLOCK = { start: 30404, count: 7, optional: true };
// remote power the inverter applies, -100..100 %
const VPP_APPLIED = 30474;
const VPP_APPLIED_BLOCK = { start: VPP_APPLIED, count: 1, optional: true };

const GRID_FIRST_RATE = 3036;
const BAT_FIRST_RATE = 3047;
const AC_CHARGE = 3049;
/** Time periods 1-9 (start, end): bit 15 enable, bits 13-14 priority, bits 8-12 hour, 0-7 minute. */
const PERIODS = [3038, 3040, 3042, 3044, 3050, 3052, 3054, 3056, 3058];
const BAT_FIRST = 1;
const GRID_FIRST = 2;
const DAY_END = (23 << 8) | 59;
const LEGACY_BLOCK = {
  start: GRID_FIRST_RATE, count: 24, optional: true, everyMs: 10 * 60 * 1000,
};
const LEGACY_REGISTERS = [GRID_FIRST_RATE, BAT_FIRST_RATE, AC_CHARGE, ...PERIODS.flatMap((start) => [start, start + 1])];
const LEGACY_STEP = 10;
const LEGACY_INTERVAL_MS = 5 * 60 * 1000;
const LEGACY_KEEP_ALIVE_S = 30;

const CONTROL_CAPABILITIES = ['target_power', 'target_power_mode', 'battery_min_soc', 'battery_max_soc', 'alarm_generic.control'];

/**
 * SoC limits [min, max] per route, both stored. TL-XH: the stop SoCs of the priorities this app
 * runs (grid first discharges, battery first charges); VPP: on-grid discharge and charge cut-off.
 */
const SOC_REGISTERS = { vpp: [30405, 30404], legacy: [3037, 3048] };

/**
 * TL-XH 3067: on-grid stop SoC in grid first (V1.39). Newer firmware stops discharging on this one,
 * not 3037 (Homey forum topic 45487, #1172), so the min also goes here when it reads 1-100.
 * Older firmware reads 0 (AvL5).
 */
const ON_GRID_STOP_SOC = 3067;

/**
 * The battery's power in W that 3036/3047 and 30409 are percentages of: BDC module 1 (holding
 * 3111, "Mxxxx" as holding 121 is for the inverter: 25 = 2.5 kW). Field test on a MIN 6000TL-XH
 * with APX: 3111 = 25, and 10 % charged at 250 W. Else the inverter's rated power.
 * Capped by input 3207 ("Reserved" in V1.39), assumed the APX pack's power (not verified).
 * undefined when neither is known.
 */
const batteryMax = (detected) => {
  const known = [detected.bdcPower || detected.ratedPower, detected.packPower].filter((power) => power > 0);
  return known.length ? Math.min(...known) : undefined;
};

/** 'vpp', 'legacy' or null: how this unit's battery is controlled. */
const controlRoute = (detected) => {
  if (!(batteryMax(detected) > 0)) return null;
  if (detected.vppControl) return 'vpp';
  return detected.legacyControl ? 'legacy' : null;
};

/** Modes this app runs, with their setpoint in W (> 0 charging). */
const REMOTE_MODES = {
  homey: (device) => device.getCapabilityValue('target_power') || 0,
  force_charge: (device) => batteryMax(device.detected),
  force_discharge: (device) => -batteryMax(device.detected),
};

const remoteMode = (device) => device.getStoreValue('remoteMode') || false;

/** This app runs the battery, and no other writer has taken over since. */
const remoteInControl = (device) => REMOTE_MODES[remoteMode(device)] !== undefined
  && !device.getStoreValue('controlOverridden');

/** A setpoint in W as a whole percent of the battery's power, -100..100. */
const percentOf = (device, watts) => {
  const pct = Math.round(((Number(watts) || 0) / batteryMax(device.detected)) * 100);
  return Math.max(-100, Math.min(100, pct));
};

/** Another writer took over: alarm, timeline note, and this app stops writing. */
const handOver = async (device, why) => {
  device.log(`battery control taken over by another writer: ${why}`);
  await device.setStoreValue('remoteMode', false);
  // what the user set elsewhere is now their own setting
  await device.setStoreValue('legacyOriginal', null);
  device.pending = null;
  // 30100 is the other writer's now: not ours to keep or to clear
  if (controlRoute(device.detected) === 'vpp' && device.client) {
    setHolder(device, device.client, 'battery', false);
    await device.noteWrites({ [VPP_AUTHORITY]: null, [REMOTE_ENABLE]: null, [REMOTE_ENABLE + 2]: null });
  }
  device.rereadBlocks();
  await device.onControlOverridden();
};

/** Whether `regs` holds other values than this app wrote, outside its own writes. */
const changedSinceWrite = (regs, device, registers) => {
  if (device.controlsRunning > 0 || device.controlEndedAt >= device.pollStartedAt) return [];
  const written = device.getStoreValue('writtenRegisters') || {};
  return registers.filter((register) => {
    const value = u16(regs, register);
    return value !== undefined && written[register] && value !== written[register].value;
  });
};

// VPP

const vpp = {
  /** 30407-30409 for `watts`, as words. */
  words: (device, watts) => [1, VPP_RUN_MINUTES, percentOf(device, watts) & 0xffff],

  /** Without 30410 a charge setpoint stops at PV power. Stored, so on until leave() puts it back. */
  async allowGridCharge(client, device) {
    if (Number.isInteger(device.getStoreValue('acChargeBefore'))) return;
    const before = u16(await readRegisters(client, { start: VPP_AC_CHARGE, count: 1, optional: true }), VPP_AC_CHARGE);
    if (before === undefined) return;
    if (before !== 1) {
      if (writeLimitReached(device)) {
        device.log('VPP: charging from PV only, daily limit of stored writes reached');
        return;
      }
      await client.writeRegister(VPP_AC_CHARGE, 1);
      await countWrite(device);
    }
    await device.setStoreValue('acChargeBefore', before);
  },

  async enter(client, device, watts, reason) {
    await takeAuthority(client, device, 'battery');
    if (watts > 0) await vpp.allowGridCharge(client, device);
    const words = vpp.words(device, watts);
    await client.writeRegisters(REMOTE_ENABLE, words);
    await device.noteWrites({ [VPP_AUTHORITY]: 1, [REMOTE_ENABLE]: 1, [REMOTE_ENABLE + 2]: words[2] });
    device.log(`VPP ${reason}: ${percentOf(device, watts)} % for ${VPP_RUN_MINUTES} min`);
  },

  /** Each step can run again: a leave that failed halfway is finished by keepAlive (vppLeaving). */
  async leave(client, device, reason) {
    await client.writeRegister(REMOTE_ENABLE, 0);
    await releaseAuthority(client, device, 'battery');
    const acChargeBefore = device.getStoreValue('acChargeBefore');
    if (Number.isInteger(acChargeBefore)) {
      if (acChargeBefore !== 1) await client.writeRegister(VPP_AC_CHARGE, acChargeBefore);
      await device.setStoreValue('acChargeBefore', null);
    }
    await device.noteWrites({ [VPP_AUTHORITY]: null, [REMOTE_ENABLE]: null, [REMOTE_ENABLE + 2]: null });
    device.log(`VPP ${reason}: self-consumption`);
  },

  /** Another VPP (e.g. an energy provider through Growatt's cloud) holds control authority. */
  async otherWriter(client, device) {
    const authority = u16(await readRegisters(client, VPP_AUTHORITY_BLOCK), VPP_AUTHORITY);
    const written = device.getStoreValue('writtenRegisters') || {};
    return authority === 1 && !written[VPP_AUTHORITY] && !authorityHolders(device, client).includes('export');
  },

  modeShown(regs) {
    const authority = u16(regs, VPP_AUTHORITY);
    if (authority === undefined) return undefined;
    return authority === 1 && u16(regs, REMOTE_ENABLE) === 1 ? 'external' : 'self_consumption';
  },

  overridden(regs, device) {
    const changed = changedSinceWrite(regs, device, [VPP_AUTHORITY, REMOTE_ENABLE, REMOTE_ENABLE + 2]);
    return changed.map((register) => `${register}=${u16(regs, register)}`);
  },
};

// TL-XH without VPP

const period = (enabled, priority, hour, minute) => ((enabled ? 1 : 0) << 15) | (priority << 13) | (hour << 8) | minute;

/** The registers to write for a mode and setpoint, given what the inverter holds now. */
const legacyWanted = (device, current, watts) => {
  const pct = percentOf(device, watts);
  const step = Math.max(1, Math.min(100, Math.round(Math.abs(pct) / LEGACY_STEP) * LEGACY_STEP)) || 1;
  const wanted = {};
  // other periods off: one period decides the whole day
  for (const start of PERIODS.slice(1)) {
    const value = current[start];
    if (value !== undefined && value & 0x8000) wanted[start] = value & 0x7fff;
  }
  wanted[PERIODS[0]] = period(true, pct < 0 ? GRID_FIRST : BAT_FIRST, 0, 0);
  wanted[PERIODS[0] + 1] = DAY_END;
  // 0 W: battery first at the lowest rate, so it charges from PV at most and does not discharge
  if (pct < 0) wanted[GRID_FIRST_RATE] = step;
  else wanted[BAT_FIRST_RATE] = pct === 0 ? 1 : step;
  // charging from the grid as well, as VPP 30410; at 0 W not, so it charges from PV at most
  const own = device.getStoreValue('legacyOriginal')?.[AC_CHARGE];
  let acCharge = Number.isInteger(own) ? own : current[AC_CHARGE];
  if (pct > 0) acCharge = 1;
  else if (pct === 0) acCharge = 0;
  if (acCharge !== undefined) wanted[AC_CHARGE] = acCharge;
  return wanted;
};

/** register -> value of LEGACY_REGISTERS as read now. */
const readLegacy = async (client) => {
  const regs = await readRegisters(client, LEGACY_BLOCK);
  return Object.fromEntries(LEGACY_REGISTERS.map((register) => [register, u16(regs, register)]));
};

/** Write the registers in `wanted` that differ from `current`; periods as one start-end pair. */
const writeLegacy = async (client, device, current, wanted, reason) => {
  const changed = Object.keys(wanted).map(Number).filter((register) => current[register] !== wanted[register]);
  if (!changed.length) return false;
  for (const start of PERIODS) {
    if (changed.includes(start) || changed.includes(start + 1)) {
      // eslint-disable-next-line no-await-in-loop
      await client.writeRegisters(start, [wanted[start] ?? current[start], wanted[start + 1] ?? current[start + 1]]);
    }
  }
  for (const register of changed.filter((r) => !PERIODS.includes(r) && !PERIODS.includes(r - 1))) {
    // eslint-disable-next-line no-await-in-loop
    await client.writeRegister(register, wanted[register]);
  }
  await countWrite(device);
  device.log(`TL-XH settings ${reason}: ${changed.map((register) => `${register}=${wanted[register]}`).join(', ')}`);
  return true;
};

const legacy = {
  /**
   * Apply a mode and setpoint, or keep it as pending when the last write is too recent.
   * @returns {Promise<boolean>} whether it was applied now
   */
  async apply(client, device, watts, reason, { now = false } = {}) {
    const last = Math.max(0, ...recentWrites(device));
    if (!now && Date.now() - last < LEGACY_INTERVAL_MS) {
      if (device.pending?.watts !== watts) {
        device.log(`TL-XH settings ${reason}: ${watts} W waits ${Math.ceil((LEGACY_INTERVAL_MS - (Date.now() - last)) / 1000)} s (flash wear)`);
      }
      device.pending = { watts, reason };
      return false;
    }
    const current = await readLegacy(client);
    const wanted = legacyWanted(device, current, watts);
    const changes = Object.keys(wanted).filter((register) => current[register] !== wanted[register]);
    if (changes.length && writeLimitReached(device)) throw writeLimitError(device);
    if (!device.getStoreValue('legacyOriginal')) {
      await device.setStoreValue('legacyOriginal', current);
      device.log(`TL-XH settings kept to write back: ${JSON.stringify(current)}`);
    }
    device.pending = null;
    await writeLegacy(client, device, current, wanted, reason);
    await device.noteWrites(Object.fromEntries(Object.keys(wanted).map((register) => [register, wanted[register]])));
    return true;
  },

  /** The user's own settings back, also within the interval and over the daily limit (safety first). */
  async restore(client, device, reason) {
    const original = device.getStoreValue('legacyOriginal');
    device.pending = null;
    if (original) {
      const current = await readLegacy(client);
      const wanted = Object.fromEntries(Object.entries(original).filter(([, value]) => value !== undefined && value !== null));
      await writeLegacy(client, device, current, wanted, reason);
    }
    await device.noteWrites(Object.fromEntries(LEGACY_REGISTERS.map((register) => [register, null])));
    await device.setStoreValue('legacyOriginal', null);
  },

  overridden(regs, device) {
    const changed = changedSinceWrite(regs, device, LEGACY_REGISTERS);
    return changed.map((register) => `${register}=${u16(regs, register)}`);
  },
};

const routes = { vpp, legacy };

/** Another writer changed what this app wrote: the alarm, latched until the user takes control again. */
const controlOverridden = (regs, device) => {
  const latched = () => Boolean(device.getStoreValue('controlOverridden'));
  const route = routes[controlRoute(device.detected)];
  if (!route || !remoteInControl(device)) return latched();
  const changed = route.overridden(regs, device);
  if (!changed.length) return latched();
  handOver(device, changed.join(', ')).catch((error) => device.error(error));
  return true;
};

/** The mode shown: ours, else what the inverter runs. */
const modeShown = (regs, device) => {
  if (remoteInControl(device)) return remoteMode(device);
  if (controlRoute(device.detected) === 'vpp') return vpp.modeShown(regs);
  // without VPP the inverter runs its own time periods
  return 'self_consumption';
};

const batteryControl = {
  capabilities: ['target_power', 'target_power_mode'],
  watched: true,
  keepAliveSeconds: (device) => (controlRoute(device.detected) === 'vpp' ? VPP_KEEP_ALIVE_S : LEGACY_KEEP_ALIVE_S),
  initial: { target_power: 0 },
  guard: async ({ client, device, values }) => {
    if (controlRoute(device.detected) !== 'vpp') return null;
    if (!REMOTE_MODES[targetPowerMode(device, values)] || remoteInControl(device)) return null;
    return (await vpp.otherWriter(client, device)) ? 'errors.otherEms' : null;
  },
  write: async ({ client, device, values }) => {
    const route = controlRoute(device.detected);
    if (!route) throw Object.assign(Error(device.homey.__('errors.notSupported')), { refusal: true });
    const mode = targetPowerMode(device, values);
    if (REMOTE_MODES[mode]) {
      const watts = mode === 'homey' && values.target_power !== undefined ? values.target_power : REMOTE_MODES[mode](device);
      if (route === 'vpp') await vpp.enter(client, device, watts, mode);
      // a mode change goes now; a new setpoint in the same mode may wait
      else await legacy.apply(client, device, watts, mode, { now: mode !== remoteMode(device) });
      await device.setStoreValue('remoteMode', mode);
      // a VPP leave still pending is superseded
      if (route === 'vpp') await device.setStoreValue('vppLeaving', false);
      await showTargetPowerMode(device, mode);
      return;
    }
    if (mode !== 'self_consumption') throw Object.assign(Error(device.homey.__('errors.notSupported')), { refusal: true });
    if (route === 'vpp') {
      // first, so keepAlive does not resume the setpoint when the leave fails halfway
      await device.setStoreValue('vppLeaving', true);
      await device.setStoreValue('remoteMode', false);
      await vpp.leave(client, device, 'set by the user');
      await device.setStoreValue('vppLeaving', false);
      return;
    }
    await legacy.restore(client, device, 'set by the user');
    await device.setStoreValue('remoteMode', false);
  },
  keepAlive: async ({ client, device }) => {
    if (device.getStoreValue('vppLeaving') && !remoteMode(device)) {
      await vpp.leave(client, device, 'retried');
      await device.setStoreValue('vppLeaving', false);
      return;
    }
    if (!remoteInControl(device)) return;
    if (controlRoute(device.detected) === 'vpp') {
      const watts = REMOTE_MODES[remoteMode(device)](device);
      if ((device.getStoreValue('writtenRegisters') || {})[VPP_AUTHORITY]) {
        // control taken before holders were recorded
        setHolder(device, client, 'battery', true);
        await client.writeRegisters(REMOTE_ENABLE, vpp.words(device, watts));
        return;
      }
      // after an app stop (release cleared 30100): take it back, unless another VPP took it
      if (await vpp.otherWriter(client, device)) await handOver(device, 'control authority taken while the app was stopped');
      else await vpp.enter(client, device, watts, 'resume');
      return;
    }
    if (device.pending) await legacy.apply(client, device, device.pending.watts, device.pending.reason);
  },
  // VPP: back to the inverter's own mode when the app stops, and resumed by keepAlive after a
  // restart (the store keeps remoteMode). TL-XH: stored settings stay, written back only on delete
  release: async ({ client, device, deleted }) => {
    if (!remoteInControl(device)) return;
    if (controlRoute(device.detected) === 'vpp') await vpp.leave(client, device, deleted ? 'device deleted' : 'app stopped');
    else if (deleted) await legacy.restore(client, device, 'device deleted');
  },
};

/** battery_min_soc (0) or battery_max_soc (1) as 0-1 (as dim) from the route's register in %. */
const socLimit = (index) => (regs, device) => {
  const register = SOC_REGISTERS[controlRoute(device.detected)]?.[index];
  const value = register === undefined ? undefined : u16(regs, register);
  return value > 0 && value <= 100 ? value / 100 : undefined;
};

/** Min 10-50 %, max 50-100 %, as the capability options. Stored, so only a change is written. */
const socControl = {
  capabilities: ['battery_min_soc', 'battery_max_soc'],
  guard: ({ device, values }) => {
    // a limit not read yet is not checked
    const pick = (cap) => {
      const value = values[cap] !== undefined ? values[cap] : device.getCapabilityValue(cap);
      return typeof value === 'number' ? Math.round(value * 100) : null;
    };
    const min = pick('battery_min_soc');
    const max = pick('battery_max_soc');
    const valid = (min === null || (min >= 10 && min <= 50)) && (max === null || (max >= 50 && max <= 100));
    return valid ? null : 'errors.socRange';
  },
  write: async ({ client, device, values }) => {
    const registers = SOC_REGISTERS[controlRoute(device.detected)];
    if (!registers) throw Object.assign(Error(device.homey.__('errors.notSupported')), { refusal: true });
    const legacyRoute = registers === SOC_REGISTERS.legacy;
    const last = legacyRoute ? ON_GRID_STOP_SOC : Math.max(...registers);
    const block = { start: Math.min(...registers), count: last - Math.min(...registers) + 1 };
    const current = await readRegisters(client, block);
    const onGrid = u16(current, ON_GRID_STOP_SOC);
    const targets = [['battery_min_soc', registers[0]], ['battery_max_soc', registers[1]]];
    if (legacyRoute && onGrid > 0 && onGrid <= 100) targets.push(['battery_min_soc', ON_GRID_STOP_SOC]);
    const wanted = targets
      .filter(([cap]) => values[cap] !== undefined)
      .map(([cap, register]) => [register, Math.round(values[cap] * 100)])
      .filter(([register, value]) => u16(current, register) !== value);
    if (!wanted.length) return;
    if (writeLimitReached(device)) throw writeLimitError(device);
    for (const [register, value] of wanted) {
      // eslint-disable-next-line no-await-in-loop
      await client.writeRegister(register, value);
      device.log(`SoC limit ${register}: ${value} %`);
    }
    await countWrite(device);
  },
};

/*
 * tlx BMS cell maximum temperature (0.1 °C, 0 when not reported): 3218, else 3192 (V1.39). A MIN
 * TL-XH with APX reads 0 at 3218, and 3193 <= 3191 (average) <= 3192 (maximum) within -40..125 °C;
 * 3192 is taken only in that order.
 */
const tlxBatteryTemperature = (regs) => {
  const bms = i16(regs, I + 3218);
  if (bms !== 0) return bms;
  const [average, maximum, minimum] = [3191, 3192, 3193].map((address) => i16(regs, I + address));
  const ordered = minimum <= average && average <= maximum && minimum >= -400 && maximum <= 1250;
  return maximum && ordered ? maximum : 0;
};

const batteryReadings = batteryDecoders({
  side: (device) => batterySide(device.detected),
  flow: (regs, device) => {
    const { charge, discharge } = batteryPower(regs, device);
    const data = {
      ppv: tenths(regs, at(device, 3001, 1), 0), pac: acPower(regs, device), pcharge1: charge, pdischarge1: discharge,
    };
    return {
      ac: data.pac,
      battery: batteryNet(regs, device),
      solar: calcSolarAC(data.pac, charge, discharge, inverterEfficiency(data, settingsOf(device)), data.ppv),
      pv: data.ppv,
    };
  },
  charged: (regs, device) => tenths(regs, at(device, 3131, 1058), 2),
  discharged: (regs, device) => tenths(regs, at(device, 3127, 1054), 2),
});

const battery = {
  ...common,
  identityBlocks: () => [
    ...IDENTITY,
    // tlx: BDC connect state, then total discharge and charge; V1.24 ranges end at 3124
    {
      start: 3118, count: 7, input: true, optional: true,
    },
    {
      start: 3125, count: 8, input: true, optional: true,
    },
    {
      start: 1014, count: 46, input: true, optional: true,
    }, // storage: SoC, total discharge and charge
  ],
  pairable: (regs) => !unsupportedModel(regs) && [hasBattery(regs, 'tlx'), hasBattery(regs, 'storage')].includes(true),
  detectedSettings: (detected, device) => {
    const route = controlRoute(detected);
    if (!route && detected.vppControl !== false) return { batteryControl: '' };
    return { batteryControl: device.homey.__(`settings.batteryControl.${route || 'none'}`) };
  },
  detect: (regs, previous, base, refused) => {
    const detected = detect(regs, previous, base, refused);
    // read with the detection's holding 3000-3124
    const legacyControl = detected.family === 'tlx' ? answered(regs, refused, { start: 3000 }) : false;
    const bdcPower = u16(regs, 3111) > 0 ? u16(regs, 3111) * 100 : undefined;
    // APX: 2.5 kW per module, so anything lower is not the pack's power; null clears a stored one
    const pack = detected.family === 'tlx' ? u16(regs, I + 3207) : undefined;
    const packPower = pack === undefined ? undefined : (pack >= 2500 && pack) || null;
    return {
      ...detected,
      ...Object.fromEntries(Object.entries({ legacyControl, bdcPower, packPower }).filter(([, value]) => value !== undefined)),
    };
  },
  // from the first register read to the SoH (3222 / 1096), then what the battery control reads back
  blocks: (base, detected) => {
    const control = {
      vpp: [{ ...VPP_AUTHORITY_BLOCK, everyMs: VPP_KEEP_ALIVE_S * 1000 }, { ...VPP_BATTERY_BLOCK, everyMs: VPP_KEEP_ALIVE_S * 1000 },
        { ...VPP_APPLIED_BLOCK, everyMs: VPP_KEEP_ALIVE_S * 1000 }],
      legacy: [LEGACY_BLOCK],
    }[controlRoute(detected)] || [];
    if (detected.family === 'tlx') {
      // PV and AC power right before the battery's, for its AC side
      return [{ start: 3001, count: 24, input: true }, { start: 3127, count: 96, input: true }, ...control];
    }
    if (['storage', 'spa'].includes(detected.family)) return [{ start: 1009, count: 88, input: true }, ...control];
    return [{ start: 0, count: 8 }];
  },
  capabilities: {
    // > 0 charging, as Homey
    measure_power: batteryReadings.measure_power,
    // owned by Homey: see `controls`
    target_power: null,
    target_power_mode: modeShown,
    'measure_power.dc_battery': batteryReadings['measure_power.dc_battery'],
    measure_battery: (regs, device) => u16(regs, at(device, 3171, 1014)),
    battery_charging_state: (regs, device) => {
      const net = batteryNet(regs, device);
      if (net === undefined) return undefined;
      if (net > BATTERY_IDLE_BAND_W) return 'charging';
      if (net < -BATTERY_IDLE_BAND_W) return 'discharging';
      return 'idle';
    },
    battery_min_soc: socLimit(0),
    battery_max_soc: socLimit(1),
    // 0.1 V; tlx 3169 is documented as 0.01 V but reads 0.1 V on a MIN TL-XH (cloud bdc1Vbat agrees)
    measure_voltage: (regs, device) => round(scale(u16(regs, at(device, 3169, 1013)), 10), 1),
    'meter_power.charged': batteryReadings['meter_power.charged'],
    'meter_power.discharged': batteryReadings['meter_power.discharged'],
    'meter_power.dc_charged': batteryReadings['meter_power.dc_charged'],
    'meter_power.dc_discharged': batteryReadings['meter_power.dc_discharged'],
    // storage: 1040 is documented as 0.1 °C, but reads whole degrees on an SPH (Homey forum topic 45487, #686)
    measure_temperature: (regs, device) => {
      if (family(device) !== 'tlx') return i16(regs, I + 1040);
      const value = tlxBatteryTemperature(regs);
      // null clears a reading shown before
      if (value === 0) return null;
      return round(scale(value, 10), 1);
    },
    // 0 while the BMS does not report it; SoH moves over months, so the last value stays
    measure_soh: (regs, device) => u16(regs, at(device, 3222, 1096)) || undefined,
    'alarm_generic.control': controlOverridden,
  },

  capabilityOptions: (detected) => {
    const route = controlRoute(detected);
    const titles = detected.family ? batteryTitles(batterySide(detected)) : {};
    if (!route) return titles;
    // TL-XH without VPP: the 10 % steps it is written in
    const max = batteryMax(detected);
    const step = Math.max(1, Math.round(max / (route === 'vpp' ? 100 : 10)));
    return { ...titles, target_power: { min: -max, max, step } };
  },

  unsupported: (detected) => [
    ...(controlRoute(detected) ? [] : CONTROL_CAPABILITIES),
    ...(batterySide(detected) === 'ac' ? [] : DC_BATTERY_CAPABILITIES),
  ],

  controls: [batteryControl, socControl],
  // as the inverter's
  unitStore: ['remoteMode', 'legacyOriginal', 'acChargeBefore', 'vppLeaving', 'storedWrites'],
  forgetUnit: (device) => forgetHolder(device, 'battery'),

  afterData: async (regs, device) => {
    // mode Homey holds the setpoint until a Flow changes it
    const homeyMode = remoteInControl(device) && remoteMode(device) === 'homey';
    // 30100 = 1 with 30407 = 0 puts the battery in standby (0xAHA PR #460, MIN TL-XH; not verified here)
    const idleForExport = !remoteInControl(device) && controlRoute(device.detected) === 'vpp' && Boolean(device.client)
      && authorityHolders(device, device.client).includes('export');
    const warning = (homeyMode && 'warnings.homeyMode') || (idleForExport && 'warnings.exportIdle') || null;
    await device.showWarning('control', warning && device.homey.__(warning));
    // for diagnostics reports: the control registers, each time they change
    const registers = {
      vpp: [VPP_AUTHORITY, 30404, 30405, REMOTE_ENABLE, REMOTE_ENABLE + 1, REMOTE_ENABLE + 2, VPP_AC_CHARGE],
      legacy: [...LEGACY_REGISTERS, ...SOC_REGISTERS.legacy].sort((a, b) => a - b),
    }[controlRoute(device.detected)];
    if (!registers || registers.some((register) => u16(regs, register) === undefined)) return;
    const applied = i16(regs, VPP_APPLIED);
    const text = [...registers.map((register) => `${register}=${u16(regs, register)}`),
      ...(controlRoute(device.detected) === 'vpp' && applied !== undefined ? [`${VPP_APPLIED}=${applied}`] : [])].join(' ');
    if (text !== device.controlLogged) device.log(`control registers: ${text}`);
    device.controlLogged = text;
  },
};

// --- meter --------------------------------------------------------------------------------

const meter = {
  ...common,
  // read through the inverter, so it goes silent with it at night
  sleepsWith: 'inverter_modbus',
  identityBlocks: () => [
    ...IDENTITY,
    {
      start: 3041, count: 34, input: true, optional: true,
    }, // tlx: power and energy to user and to grid
    {
      start: 1021, count: 31, input: true, optional: true,
    }, // storage: power and energy to user and to grid
  ],
  pairable: (regs) => !unsupportedModel(regs) && [hasMeter(regs, 'tlx'), hasMeter(regs, 'storage')].includes(true),
  blocks: (base, detected) => {
    if (detected.family === 'tlx') return [{ start: 3041, count: 34, input: true }];
    if (['storage', 'spa'].includes(detected.family)) return [{ start: 1021, count: 31, input: true }];
    return [{ start: 0, count: 8 }];
  },
  capabilities: {
    // to user (import) minus to grid (export): > 0 importing, as Homey
    measure_power: (regs, device) => {
      const imported = tenths(regs, at(device, 3041, 1021), 0);
      const exported = tenths(regs, at(device, 3043, 1029), 0);
      if (imported === undefined || exported === undefined) return undefined;
      return imported - exported;
    },
    'meter_power.imported': counter('meter_power.imported', 3069, 1046),
    'meter_power.exported': counter('meter_power.exported', 3073, 1050),
  },
};

module.exports = {
  inverter, battery, meter, MODELS, familyOf, dtcOf,
};
