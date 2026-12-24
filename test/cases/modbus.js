'use strict';

/* The local Modbus drivers outside Homey, against a fake Modbus TCP server per register family:
   manifests against the point map, pairing (with its detection), a first start without migration,
   decoded values, and the power limit control. Register values are synthetic, from the protocol
   documents' layout (lib/growattModbusPointMap.js). */

const {
  DRIVERS, manifest, brand, homey, logs, registerCapture, INPUT, serve, pairAndStart, stop,
} = require('../modbus-harness');
const ModbusClient = require('../../lib/ModbusClient');

// --- fake inverters -----------------------------------------------------------------------

const ascii = (text) => Array.from({ length: text.length / 2 }, (_, i) => text.charCodeAt(2 * i) * 256 + text.charCodeAt(2 * i + 1));
const u32 = (value) => [Math.floor(value / 0x10000), value % 0x10000];
const put = (map, address, words) => words.forEach((w, i) => {
  map[address + i] = w;
});

/** Holding 0-124 as the documents lay it out; `dtc43` in 43, trackers/phases in 44. */
const holdingBlock = ({
  serial, dtc43, tp, pmax,
}) => {
  const h = {};
  for (let a = 0; a < 125; a += 1) h[a] = 0;
  put(h, 3, [100]); // not limited (a MIN TL-XH starts at 100)
  put(h, 6, u32(pmax * 10));
  put(h, 9, ascii('DM1.0 ZBAA'.padEnd(12, ' ')));
  put(h, 23, ascii(serial));
  put(h, 43, [dtc43, tp]);
  return h;
};

const fill = (map, start, count) => {
  for (let a = start; a < start + count; a += 1) if (map[a] === undefined) map[a] = 0;
};

const MIN_XH = (() => {
  const holding = {
    ...holdingBlock({
      serial: 'MXH1234567', dtc43: 0, tp: 0x0201, pmax: 5000,
    }),
    30000: 5100,
  };
  // battery settings as on a MIN 6000TL-XH with APX: period 1 battery first 00:05-23:55, BDC 2.5 kW
  fill(holding, 3000, 125);
  put(holding, 3036, [100, 10, 0xa005, 0x1737]);
  put(holding, 3047, [100, 100, 0]);
  put(holding, 3111, [25]);
  put(holding, 122, [1, 1000]); // export limitation by an RS485 meter, at 100 %
  const input = {};
  put(input, 3000, [1]); // normal
  put(input, 3001, u32(30000)); // PV 3000 W
  put(input, 3003, [3500, 45, ...u32(16000), 3400, 41, ...u32(14000)]); // PV1, PV2
  put(input, 3023, u32(25000)); // AC 2500 W
  put(input, 3025, [5000, 2301, 108]);
  put(input, 3041, [...u32(1000), ...u32(4000), ...u32(15000)]); // to user 100 W, to grid 400 W, load
  put(input, 3049, [...u32(123), ...u32(45678), ...u32(51234)]); // Eac today, Eac total, Epv total
  put(input, 3069, u32(9876)); // to user total 987.6 kWh
  put(input, 3073, u32(5432)); // to grid total 543.2 kWh
  put(input, 3083, u32(150)); // Epv today 15.0 kWh
  put(input, 3093, [452]);
  put(input, 3118, [1]); // BDC1 connected
  put(input, 3127, u32(3210)); // discharged total 321.0 kWh
  put(input, 3131, u32(3456)); // charged total 345.6 kWh
  put(input, 3169, [4015, 0, 67]); // 401.5 V, SoC 67 %
  put(input, 3178, [...u32(0), ...u32(4500)]); // charging 450 W
  put(input, 3218, [251]);
  put(input, 3222, [98]);
  fill(input, 3000, 250);
  return { holding, input };
})();

const SPH = (() => {
  const holding = holdingBlock({
    serial: 'SPH7654321', dtc43: 3502, tp: 0x0201, pmax: 6000,
  });
  const input = {};
  put(input, 0, [1, ...u32(20000)]);
  put(input, 35, u32(18000));
  put(input, 37, [5001, 2310, 80]);
  put(input, 53, [...u32(100), ...u32(2000)]);
  put(input, 59, u32(60)); // Epv1 today
  put(input, 63, u32(40)); // Epv2 today
  put(input, 91, u32(2500)); // Epv total
  put(input, 1009, [...u32(5000), ...u32(0), 520, 55]); // discharging 500 W, 52.0 V, SoC 55 %
  put(input, 1021, u32(2000)); // to user 200 W
  put(input, 1029, u32(0));
  put(input, 1040, [24]);
  put(input, 1046, u32(1111));
  put(input, 1050, u32(2222));
  put(input, 1054, u32(700));
  put(input, 1058, u32(800));
  fill(input, 0, 125);
  fill(input, 1000, 125);
  return { holding, input };
})();

const TL3 = (() => {
  const holding = holdingBlock({
    serial: 'TL3ABCDEFG', dtc43: 0, tp: 0x0203, pmax: 10000,
  });
  const input = {};
  put(input, 1, u32(40000));
  put(input, 35, u32(38000));
  put(input, 55, u32(99999));
  fill(input, 0, 125);
  return { holding, input };
})();

/** The capture blocks in the log, and whether each holds the registers the fake server serves. */
const capturesOf = (unit) => {
  const { captures, errors } = registerCapture.parseLog(logs.join('\n'));
  const asServed = Object.values(captures).every((capture) => [...registerCapture.fromRuns(capture.registers)]
    .every(([address, word]) => (address >= INPUT ? unit.input[address - INPUT] : unit.holding[address]) === word));
  return { captures, errors, asServed };
};

/** Export limit (holding 123, only with 122 on), status, temperature derating, fault codes. */
const exportAndStatus = async (t, unitCase, device, writes) => {
  const name = `${unitCase.name}: inverter`;
  const { holding, input } = unitCase.unit;
  const exportControl = brand.pointMap.inverter_modbus.controls.find((item) => item.capabilities.includes('export_limit'));
  writes.length = 0;
  await device.writeControl(exportControl, { export_limit: 0 });
  t.eq(JSON.stringify(writes), '[[123,0]]', `${name}: export limit 0 W writes 0 to 123`);
  writes.length = 0;
  await device.writeControl(exportControl, { export_limit: 0 });
  t.eq(writes.length, 0, `${name}: the same export limit writes nothing`);
  holding[122] = 0;
  const off = await device.writeControl(exportControl, { export_limit: 2500 }).then(() => null, (error) => error);
  t.ok(off?.refusal && /ShinePhone/.test(off.message), `${name}: refused while export limitation is off in the inverter`);
  Object.assign(holding, { 122: 1, 123: 1000 });

  Object.assign(input, {
    3000: 0x0503, 3086: 6, 3105: 302, 3106: 401,
  });
  await device.poll();
  t.eq(device.getCapabilityValue('running_state'), 'fault', `${name}: status from the low byte of 3000`);
  t.eq(device.getCapabilityValue('alarm_heat'), true, `${name}: temperature derating (3086 = 6) raises alarm_heat`);
  t.eq(device.getCapabilityValue('active_faults'), 'Fault code 302, Warning code 401', `${name}: fault and warning codes`);
  Object.assign(input, {
    3000: 1, 3086: 0, 3105: 0, 3106: 0,
  });
  await device.poll();
  t.eq(device.getCapabilityValue('active_faults'), null, `${name}: no codes clears active_faults`);
  device.problems.length = 0; // the refused export limit, not a poll problem
};

// --- battery control ----------------------------------------------------------------------

const control = brand.pointMap.battery_modbus.controls[0];
const MINUTE = 60 * 1000;

/** TL-XH without VPP: stored settings, so rounded, spaced, limited per day and written back. */
const legacyControl = async (t, unitCase, device, writes) => {
  const name = `${unitCase.name}: battery control without VPP`;
  const { holding } = unitCase.unit;
  t.ok(device.hasCapability('target_power_mode'), `${name}: offered (3111 gives ${device.detected.bdcPower} W)`);
  t.eq(device.detected.bdcPower, 2500, `${name}: battery power from BDC module 1 (3111)`);

  writes.length = 0;
  await device.writeControl(control, { target_power: 600 });
  t.eq(JSON.stringify(writes), '[[3038,[40960,5947]],[3047,20],[3049,1]]', `${name}: 600 W is battery first all day at 20 % (10 % steps of 2500 W)`);
  t.eq(device.getStoreValue('legacyOriginal')[3038], 0xa005, `${name}: the user's own period 1 is kept`);

  writes.length = 0;
  await device.writeControl(control, { target_power: 1200 });
  t.eq(writes.length, 0, `${name}: a new setpoint within 5 minutes waits`);
  await device.setStoreValue('storedWrites', [Date.now() - 6 * MINUTE]);
  await device.keepAlive();
  t.eq(JSON.stringify(writes), '[[3047,50]]', `${name}: the waiting setpoint is written after 5 minutes, only what changed`);

  writes.length = 0;
  await device.setStoreValue('storedWrites', [Date.now() - 6 * MINUTE]);
  await device.writeControl(control, { target_power: 1150 });
  t.eq(writes.length, 0, `${name}: a setpoint in the same 10 % step writes nothing`);

  await device.setStoreValue('storedWrites', Array.from({ length: 24 }, (_, i) => Date.now() - (i + 6) * MINUTE));
  const refused = await device.writeControl(control, { target_power_mode: 'force_discharge' }).then(() => null, (error) => error);
  t.ok(refused?.refusal && /a day/.test(refused.message), `${name}: refused after 24 writes in 24 hours`);
  t.eq(writes.length, 0, `${name}: nothing written over the daily limit`);

  await device.writeControl(control, { target_power_mode: 'self_consumption' });
  t.eq(JSON.stringify(writes), '[[3038,[40965,5943]],[3047,100],[3049,0]]', `${name}: self-consumption writes the user's settings back, also over the limit`);
  t.eq(device.getStoreValue('legacyOriginal'), null, `${name}: nothing left to write back`);

  // SoC limits: grid first stop SoC (3037) and battery first stop SoC (3048)
  await device.setStoreValue('storedWrites', []);
  t.eq(device.getCapabilityValue('battery_min_soc'), 0.1, `${name}: minimum SoC from 3037`);
  t.eq(device.getCapabilityValue('battery_max_soc'), 1, `${name}: maximum SoC from 3048`);
  writes.length = 0;
  await device.setSocLimits({ min: 20, max: 90 });
  t.eq(JSON.stringify(writes), '[[3037,20],[3048,90]]', `${name}: the SoC limits card writes 3037 and 3048`);
  writes.length = 0;
  await device.setSocLimits({ min: 20, max: 90 });
  t.eq(writes.length, 0, `${name}: the same SoC limits write nothing`);
  const outside = await device.setSocLimits({ min: 5, max: 90 }).then(() => null, (error) => error);
  t.ok(outside?.refusal, `${name}: a minimum below 10 % is refused`);
  t.eq(holding[3067], 0, `${name}: 3067 at 0 (older firmware) is not written`);
  holding[3067] = 10;
  writes.length = 0;
  await device.setSocLimits({ min: 30, max: 90 });
  t.eq(JSON.stringify(writes), '[[3037,30],[3067,30]]', `${name}: newer firmware also gets the minimum in 3067`);
  Object.assign(holding, { 3037: 10, 3048: 100, 3067: 0 });

  // another writer (the ShinePhone app) changes what this app wrote
  await device.setStoreValue('storedWrites', []);
  await device.writeControl(control, { target_power_mode: 'force_discharge' });
  t.eq(holding[3038], 0xc000, `${name}: force discharge is grid first all day`);
  holding[3036] = 50;
  device.controlEndedAt = 0;
  device.rereadBlocks();
  await device.poll();
  t.eq(device.getCapabilityValue('alarm_generic.control'), true, `${name}: a change made elsewhere raises the alarm`);
  t.eq(device.getStoreValue('remoteMode'), false, `${name}: and this app stops controlling`);
  // back as the user had it, for the cases after this one
  Object.assign(holding, {
    3036: 100, 3038: 0xa005, 3039: 0x1737, 3047: 100,
  });
};

/** VPP with a meter: export limitation in 30200-30208, sharing control authority with the battery. */
const vppExport = async (t) => {
  const name = 'MIN TL-XH with VPP: export limit';
  const unit = { holding: { ...MIN_XH.holding }, input: { ...MIN_XH.input } };
  put(unit.holding, 30099, [201]);
  put(unit.holding, 30100, [0]);
  put(unit.holding, 30200, [0, 0, 0, 30, 0, 0, 27, 0, 0]);
  put(unit.holding, 30404, [100, 10, 10, 0, 0, 0, 0]);
  const { server, writes, port } = await serve(unit);
  try {
    const inverter = await pairAndStart('inverter_modbus', port);
    const battery = await pairAndStart('battery_modbus', port);
    t.ok(inverter && battery, `${name}: inverter and battery offered`);
    if (!inverter || !battery) return;
    const exportControl = brand.pointMap.inverter_modbus.controls.find((c) => c.capabilities.includes('export_limit'));
    t.ok(inverter.device.hasCapability('export_limit'), `${name}: offered with VPP and a meter, 122 not needed`);
    t.eq(inverter.device.getCapabilityValue('export_limit'), 5000, `${name}: off reads as the rated power`);

    writes.length = 0;
    await inverter.device.writeControl(exportControl, { export_limit: 1000 });
    t.eq(JSON.stringify(writes), '[[30100,1],[30208,2],[30202,20],[30201,20],[30200,1]]', `${name}: 1000 W is 20 %, software protection, the same limit when the meter fails`);
    writes.length = 0;
    await inverter.device.writeControl(exportControl, { export_limit: 1500 });
    t.eq(JSON.stringify(writes), '[[30202,30],[30201,30]]', `${name}: a new limit writes only what changed`);
    await inverter.device.poll();
    t.eq(inverter.device.getCapabilityValue('export_limit'), 1500, `${name}: read back from 30201`);

    // the battery leaves VPP while the export limit needs 30100
    await battery.device.writeControl(control, { target_power: -1250 });
    t.eq(battery.device.getStoreValue('controlOverridden') || false, false, `${name}: the export limit's authority is not another VPP`);
    writes.length = 0;
    await battery.device.writeControl(control, { target_power_mode: 'self_consumption' });
    t.eq(JSON.stringify(writes), '[[30407,0]]', `${name}: self-consumption keeps 30100 for the export limit`);
    await battery.device.poll();
    t.eq(battery.device.warning, homey.__('warnings.exportIdle'), `${name}: the battery warns it idles while only the export limit holds 30100`);

    await inverter.device.setStoreValue('storedWrites', Array.from({ length: 24 }, () => Date.now()));
    const tooOften = await inverter.device.writeControl(exportControl, { export_limit: 2000 }).then(() => null, (error) => error);
    t.eq(tooOften?.message, homey.__('errors.writeLimitExport', { count: 24 }), `${name}: the daily limit names the export limit`);
    await inverter.device.setStoreValue('storedWrites', []);

    writes.length = 0;
    await inverter.device.writeControl(exportControl, { export_limit: 5000 });
    t.eq(JSON.stringify(writes), '[[30200,0],[30201,0],[30202,0],[30208,0],[30100,0]]', `${name}: the rated power puts 30200-30208 back and hands back 30100`);
    await battery.device.poll();
    t.eq(battery.device.warning, null, `${name}: no warning once the limit is lifted`);
    writes.length = 0;
    await inverter.device.writeControl(exportControl, { export_limit: 5000 });
    t.eq(writes.length, 0, `${name}: lifting a limit this app did not set writes nothing`);

    // a limit set by the installer or the cloud comes back
    put(unit.holding, 30200, [1, 5]);
    await inverter.device.writeControl(exportControl, { export_limit: 1000 });
    writes.length = 0;
    await inverter.device.writeControl(exportControl, { export_limit: 5000 });
    t.eq(JSON.stringify(writes), '[[30200,0],[30201,5],[30202,0],[30208,0],[30200,1],[30100,0]]', `${name}: the installer's own limit is back`);

    // another VPP changes the battery's setpoint: control and 30100 are no longer ours
    await battery.device.writeControl(control, { target_power: -1250 });
    unit.holding[30409] = 7;
    battery.device.controlEndedAt = 0;
    battery.device.rereadBlocks();
    await battery.device.poll();
    t.eq(battery.device.getStoreValue('remoteMode'), false, `${name}: handed over to the other VPP`);
    t.ok(!Object.values(homey.settings.get('vppAuthorityHolders') || {}).flat().includes('battery'), `${name}: the battery no longer holds 30100`);
    t.ok(!(battery.device.getStoreValue('writtenRegisters') || {})[30100], `${name}: 30100 is no longer counted as written by this app`);
    const retake = await battery.device.writeControl(control, { target_power: 500 }).then(() => null, (error) => error);
    t.eq(retake?.message, homey.__('errors.otherEms'), `${name}: taking control back from the other VPP is refused`);
    stop(inverter.device);
    stop(battery.device);
  } finally {
    server.close();
  }
};

/** Unreachable: a message of its own, and the poll timer slows down to once a minute until it answers. */
const holdOff = async (t) => {
  const name = 'hold-off';
  const { server, port } = await serve(MIN_XH);
  const { device } = await pairAndStart('inverter_modbus', port);
  server.close();
  homey.app.pool.destroy(); // its open socket too
  await device.connect();
  const { setInterval } = homey;
  const realNow = Date.now;
  let now = realNow();
  let tick;
  homey.setInterval = (callback) => {
    tick = callback;
    return {};
  };
  Date.now = () => now;
  try {
    const start = now;
    const polls = [];
    const { poll } = device;
    let running;
    device.poll = () => {
      polls.push(Math.round((now - start) / 1000));
      running = poll.call(device);
      return running;
    };
    device.startPolling();
    await running;
    for (let n = 1; n <= 30; n += 1) {
      now = start + n * 10000 + (n % 2 ? 20 : -20); // the timer is never exact
      tick();
      await running; // eslint-disable-line no-await-in-loop
    }
    t.eq(polls.join(), '0,10,20,40,80,140,200,260', `${name}: normal pace for three polls, then doubling to a minute`);
    t.ok(device.problems.includes(`unavailable: ${homey.__('errors.modbusNoConnection')}`), `${name}: no connection has its own message`);
    device.readBlocks = async () => new Map([[0, 1]]);
    device.handleData = async () => {};
    device.reapplyControls = async () => {};
    device.identityRead = true;
    device.detectionDone = true;
    await device.poll();
    t.eq(device.holdOffUntil, 0, `${name}: an answer ends it`);
  } finally {
    homey.setInterval = setInterval;
    Date.now = realNow;
    stop(device);
  }
};

/** A request the server does not answer is sent again `retries` times, on a new socket. */
const timeoutRetry = async (t) => {
  const name = 'Modbus client';
  const unit = { holding: { 0: 0x1234 }, input: {} };
  const { server, port } = await serve(unit);
  try {
    t.eq(brand.pointMap.battery_modbus.timeoutRetries, 1, `${name}: Growatt retries a timeout once`);
    for (const retries of [0, 1]) {
      unit.drop = 1;
      const client = new ModbusClient({
        host: '127.0.0.1', port, timeout: 200, retries,
      });
      // eslint-disable-next-line no-await-in-loop
      const result = await client.readRegisters(0, 1).then((data) => data.readUInt16BE(0), (error) => error);
      client.destroy();
      if (retries) t.eq(result, 0x1234, `${name}: a dropped request succeeds on the retry`);
      else t.ok(result?.timedOut, `${name}: without retries a dropped request times out`);
    }

    // one shared client per server, but each caller keeps its own timeout
    const ModbusPool = require('../../lib/ModbusPool');
    const pool = new ModbusPool();
    const short = pool.acquire({ host: '127.0.0.1', port, timeout: 200 });
    const long = pool.acquire({ host: '127.0.0.1', port, timeout: 1500 });
    const elapsed = async (client) => {
      unit.drop = 1;
      const started = Date.now();
      await client.readRegisters(0, 1).catch(() => {});
      return Date.now() - started;
    };
    t.ok(await elapsed(long) >= 1400, `${name}: the second caller's longer timeout applies on a shared client`);
    t.ok(await elapsed(short) < 1000, `${name}: and the first caller keeps its shorter one`);
    pool.destroy();
  } finally {
    server.close();
  }
};

/** Detection, override check, SoC guard and pairing budget edge cases. */
const edgeCases = async (t) => {
  const name = 'Edge cases';
  const { detect, capabilityOptions, unsupported } = brand.pointMap.battery_modbus;
  const unknownPower = { family: 'tlx', vppControl: true, legacyControl: true };
  t.eq(capabilityOptions(unknownPower).target_power, undefined, `${name}: no battery power known gives no slider range`);
  t.ok(unsupported(unknownPower).includes('target_power'), `${name}: and no battery control`);
  const pack = (value) => detect(new Map([[3000 + INPUT, 0], [3207 + INPUT, value]]), {}, 0, new Set()).packPower;
  t.eq(pack(5000), 5000, `${name}: input 3207 of 2500 W or more is the pack's power`);
  t.eq(pack(0), null, `${name}: 3207 read as 0 clears a stored pack power`);
  const version0 = new Map([[30099, 0]]);
  t.eq(detect(version0, {}, 0, new Set()).vppControl, undefined, `${name}: VPP version 0 with 30100 timed out stays unknown`);
  t.eq(detect(version0, {}, 0, new Set([30100])).vppControl, false, `${name}: VPP version 0 with 30100 refused is no VPP`);

  const solar = brand.pointMap.inverter_modbus;
  const sph = { family: 'storage', hasBattery: true };
  t.eq(solar.capabilityOptions(sph).meter_power.title.en, 'Solar energy (DC)', `${name}: SPH solar energy on DC, as its battery`);
  t.ok(solar.unsupported(sph).includes('meter_power.dc_solar'), `${name}: SPH: and no second DC counter`);
  t.eq(solar.capabilityOptions({ family: 'tlx', hasBattery: true }).meter_power.title.en, 'Solar energy (AC)', `${name}: TL-XH solar energy on AC`);
  const dusk = new Map([[3023 + INPUT, 0xffff], [3024 + INPUT, 0xffce]]); // -5 W
  t.eq(solar.capabilities.measure_power(dusk, { detected: { family: 'tlx', hasBattery: false }, base: 0 }), 0, `${name}: own use at dusk is no negative solar power`);
  t.eq(brand.pointMap.meter_modbus.sleepsWith, 'inverter_modbus', `${name}: the meter sleeps with its inverter`);

  const { identity } = brand.pointMap.battery_modbus;
  const { familyOf } = require('../../lib/growattModbusPointMap');
  const hu = new Map([[43, 5401], [30000, 5401], [3000 + INPUT, 0]]);
  t.eq(identity(hu).model, 'MOD/MID TL3-HU', `${name}: DTC 5401 is named a MOD/MID TL3-HU`);
  t.eq(familyOf(hu), 'tlx', `${name}: and its register family comes from the input range`);
  t.eq(familyOf(new Map([[43, 5401], [0 + INPUT, 0]])), 'tl3', `${name}: whichever range answers`);

  const unit = { holding: { ...MIN_XH.holding }, input: { ...MIN_XH.input } };
  const { server, port } = await serve(unit);
  try {
    const started = await pairAndStart('battery_modbus', port);
    t.ok(started, `${name}: battery offered`);
    if (!started) return;
    const { device, driver } = started;
    const kept = {
      remoteMode: 'homey', legacyOriginal: { 3036: 50 }, acChargeBefore: 0, vppLeaving: true, storedWrites: [Date.now()],
    };
    for (const [key, value] of Object.entries(kept)) await device.setStoreValue(key, value); // eslint-disable-line no-await-in-loop
    homey.settings.set('vppAuthorityHolders', { [device.client.id]: ['export', 'battery'] });
    await device.forgetWrites();
    t.eq(homey.settings.get('vppAuthorityHolders')[device.client.id].join(), 'export', `${name}: nor its hold on 30100; the inverter device clears its own`);
    homey.settings.set('vppAuthorityHolders', {});
    t.ok(Object.keys(kept).every((key) => device.getStoreValue(key) === null), `${name}: a replacement unit gets nothing of the old one's control`);

    device.controlEndedAt = 0;
    await device.noteWrites({ 1: 7 });
    t.ok(device.controlEndedAt > 0, `${name}: a new own write (e.g. by keep-alive) counts as a control, so a poll that read before it sees no override`);
    device.controlEndedAt = 0;
    await device.noteWrites({ 1: 7 });
    t.eq(device.controlEndedAt, 0, `${name}: the same value again does not`);
    await device.noteWrites({ 1: null });

    // a required block failing and the control warning share the device's one warning
    await device.showWarning('control', 'control');
    device.blocks[0].failures = 3;
    await device.warnMissingBlocks();
    t.eq(device.warning, `control ${homey.__('errors.modbusPartial')}`, `${name}: both warnings shown`);
    device.blocks[0].failures = 0;
    await device.warnMissingBlocks();
    t.eq(device.warning, 'control', `${name}: a block answering again leaves the control warning`);
    await device.showWarning('control', null);
    t.eq(device.warning, null, `${name}: and clearing that clears the warning`);

    const socControl = brand.pointMap.battery_modbus.controls.find((c) => c.capabilities.includes('battery_min_soc'));
    await device.setCapabilityValue('battery_max_soc', null);
    t.eq(await socControl.guard({ device, values: { battery_min_soc: 0.2 } }), null, `${name}: a maximum not read yet does not block a valid minimum`);
    t.eq(await socControl.guard({ device, values: { battery_min_soc: 0.05 } }), 'errors.socRange', `${name}: an invalid minimum is still refused`);
    stop(device);

    // each read takes 3 s: detection gives up past its budget, the device detects at its start
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const slow = {
        readRegisters: async (start, count) => {
          now += 3000;
          return Buffer.alloc(count * 2);
        },
      };
      const pairing = { detect: true };
      t.eq(await driver.pairDetection(slow, 0, pairing, null), undefined, `${name}: pairing detection stops past its budget`);
      t.eq(pairing.detect, false, `${name}: and the next units of this pairing skip it`);
    } finally {
      Date.now = realNow;
    }
  } finally {
    server.close();
  }
};

/** MIN TL-XH on ALBA18010122 reports VPP version 0, but its VPP clock runs and control works. */
const vppVersionZero = async (t) => {
  for (const [year, route] of [[26, true], [0, false]]) {
    const name = `MIN TL-XH, VPP version 0, clock year ${year}`;
    const unit = { holding: { ...MIN_XH.holding }, input: { ...MIN_XH.input } };
    put(unit.holding, 30099, [0]);
    put(unit.holding, 30100, [0, 1, 62, 0, year, 11, 6, 11, 9, 4]);
    // eslint-disable-next-line no-await-in-loop
    const { server, port } = await serve(unit);
    try {
      homey.notifications.sent.length = 0;
      homey.app.noVppNotified = null; // a new app start
      // eslint-disable-next-line no-await-in-loop
      const started = await pairAndStart('battery_modbus', port);
      t.eq(started?.device.detected.vppControl, route, `${name}: VPP ${route ? 'detected' : 'not detected'}`);
      t.eq(started?.device.getSetting('batteryControl'), homey.__(`settings.batteryControl.${route ? 'vpp' : 'legacy'}`), `${name}: control route shown in the settings`);
      t.eq(homey.notifications.sent.some((text) => /firmware update/.test(text)), !route, `${name}: ${route ? 'no' : 'a'} timeline notice about the firmware`);
      if (started) stop(started.device);
    } finally {
      server.close();
    }
  }
};

/** MOD TL3-XH with a 15 kW BDC and a 5 kW APX pack (forum #339): input 3207 caps the base. */
const packPowerControl = async (t) => {
  const name = 'TL-XH with VPP, BDC 15 kW, pack 5 kW';
  const unit = { holding: { ...MIN_XH.holding }, input: { ...MIN_XH.input } };
  put(unit.holding, 3111, [150]);
  put(unit.input, 3207, [5000]);
  put(unit.holding, 30099, [201]);
  put(unit.holding, 30100, [0]);
  put(unit.holding, 30404, [100, 10, 10, 0, 0, 0, 0]);
  const { server, writes, port } = await serve(unit);
  try {
    const started = await pairAndStart('battery_modbus', port);
    t.ok(started, `${name}: offered`);
    if (!started) return;
    const { device } = started;
    t.eq(device.detected.packPower, 5000, `${name}: pack power from input 3207`);
    writes.length = 0;
    await device.writeControl(control, { target_power: -1200 });
    t.eq(JSON.stringify(writes), `[[30100,1],[30407,[1,5,${-24 & 0xffff}]]]`, `${name}: -1200 W is -24 % of 5000 W`);
    t.eq(device.getCapabilityOptions('target_power').max, 5000, `${name}: slider up to the pack's power`);
    await device.writeControl(control, { target_power_mode: 'self_consumption' });
    stop(device);
  } finally {
    server.close();
  }
};

/** VPP: control authority once, then the setpoint in 30407-30409, which are not stored. */
const vppControl = async (t) => {
  const name = 'MIN TL-XH with VPP: battery control';
  const unit = { holding: { ...MIN_XH.holding }, input: { ...MIN_XH.input } };
  put(unit.holding, 30099, [201]);
  put(unit.holding, 30100, [0]);
  put(unit.holding, 30404, [100, 10, 10, 0, 0, 0, 0]);
  const { server, writes, port } = await serve(unit);
  try {
    const started = await pairAndStart('battery_modbus', port);
    t.ok(started, `${name}: offered`);
    if (!started) return;
    const { device } = started;
    t.eq(device.detected.vppControl, true, `${name}: VPP detected from 30099`);
    writes.length = 0;
    await device.writeControl(control, { target_power: -1250 });
    t.eq(JSON.stringify(writes), `[[30100,1],[30407,[1,5,${-50 & 0xffff}]]]`, `${name}: -1250 W is -50 % of 2500 W, for 5 minutes`);
    writes.length = 0;
    await device.writeControl(control, { target_power: 500 });
    t.eq(JSON.stringify(writes), '[[30410,1],[30407,[1,5,20]]]', `${name}: charging allows the grid once`);
    writes.length = 0;
    await device.writeControl(control, { target_power: 500 });
    t.eq(JSON.stringify(writes), '[[30407,[1,5,20]]]', `${name}: a new setpoint writes only 30407-30409`);
    writes.length = 0;
    await device.keepAlive();
    t.eq(JSON.stringify(writes), '[[30407,[1,5,20]]]', `${name}: kept alive`);
    await device.poll();
    t.eq(device.warning, homey.__('warnings.homeyMode'), `${name}: mode Homey shows a warning`);

    // the app stops and starts again: the store keeps the mode, 30100 was cleared
    writes.length = 0;
    await device.releaseControls();
    t.eq(JSON.stringify(writes), '[[30407,0],[30100,0],[30410,0]]', `${name}: an app stop hands back control and grid charging`);
    writes.length = 0;
    await device.keepAlive();
    t.eq(JSON.stringify(writes), '[[30100,1],[30410,1],[30407,[1,5,20]]]', `${name}: after a restart keep-alive takes control authority back`);

    // another VPP took control authority while the app was stopped
    await device.releaseControls();
    unit.holding[30100] = 1;
    writes.length = 0;
    await device.keepAlive();
    t.eq(writes.length, 0, `${name}: control taken while stopped is not overwritten`);
    t.eq(device.getStoreValue('remoteMode'), false, `${name}: and this app stops controlling`);
    unit.holding[30100] = 0;
    await device.writeControl(control, { target_power: 500 });
    t.eq(device.getStoreValue('controlOverridden'), false, `${name}: setting a value again clears the override`);

    writes.length = 0;
    await device.writeControl(control, { target_power_mode: 'self_consumption' });
    t.eq(JSON.stringify(writes), '[[30407,0],[30100,0],[30410,0]]', `${name}: self-consumption clears 30407, 30100 and 30410`);
    await device.poll();
    t.eq(device.warning, null, `${name}: and self-consumption clears it`);

    // a leave that fails halfway: 30407 cleared, 30100 not
    await device.writeControl(control, { target_power: 500 });
    unit.refuseWrites = new Set([30100]);
    writes.length = 0;
    const failed = await device.writeControl(control, { target_power_mode: 'self_consumption' }).then(() => null, (error) => error);
    t.ok(failed, `${name}: a failed leave is reported`);
    t.eq(JSON.stringify(writes), '[[30407,0]]', `${name}: 30407 cleared before 30100 failed`);
    writes.length = 0;
    await device.keepAlive();
    t.eq(JSON.stringify(writes), '[[30407,0]]', `${name}: keep-alive retries the leave, not the setpoint`);
    unit.refuseWrites = null;
    writes.length = 0;
    await device.keepAlive();
    t.eq(JSON.stringify(writes), '[[30407,0],[30100,0],[30410,0]]', `${name}: and finishes it`);
    t.eq(device.getStoreValue('vppLeaving'), false, `${name}: then nothing is pending`);
    writes.length = 0;
    await device.keepAlive();
    t.eq(writes.length, 0, `${name}: and keep-alive writes nothing more`);

    writes.length = 0;
    await device.setSocLimits({ min: 15, max: 95 });
    t.eq(JSON.stringify(writes), '[[30405,15],[30404,95]]', `${name}: the SoC limits card writes 30405 and 30404`);

    // another VPP holds control authority
    unit.holding[30100] = 1;
    writes.length = 0;
    const refused = await device.writeControl(control, { target_power_mode: 'force_charge' }).then(() => null, (error) => error);
    t.ok(refused?.refusal, `${name}: refused while another VPP has control authority`);
    t.eq(writes.length, 0, `${name}: nothing written then`);
    stop(device);
  } finally {
    server.close();
  }
};

module.exports = async (t) => {
  // manifests list exactly the point map's capabilities, in its order
  for (const id of DRIVERS) {
    const listed = manifest.drivers.find((item) => item.id === id).capabilities;
    const mapped = Object.keys(brand.pointMap[id].capabilities);
    t.ok(JSON.stringify(listed) === JSON.stringify(mapped), `${id}: manifest and point map list the same capabilities`);
  }

  const cases = [
    {
      name: 'MIN TL-XH',
      unit: MIN_XH,
      family: 'tlx',
      expect: {
        inverter_modbus: {
          'measure_power.dc_solar': 3000,
          'measure_power.ac_inverter': 2500,
          meter_power: 5123.4,
          'meter_power.dc_solar': 5123.4,
          'meter_power.today': 14.55,
          'measure_voltage.pv2': 340,
          'measure_current.pv1': 4.5,
          'measure_power.pv1': 1600,
          measure_temperature: 45.2,
          target_power: 5000,
          export_limit: 5000,
          running_state: 'on_grid',
          alarm_problem: false,
          alarm_heat: false,
          active_faults: null,
        },
        battery_modbus: {
          measure_power: 441,
          'measure_power.dc_battery': 450,
          measure_battery: 67,
          battery_charging_state: 'charging',
          'meter_power.charged': 345.6,
          'meter_power.discharged': 321,
          'meter_power.dc_charged': 345.6,
          'meter_power.dc_discharged': 321,
          measure_voltage: 401.5,
          measure_soh: 98,
        },
        meter_modbus: { measure_power: -300, 'meter_power.imported': 987.6, 'meter_power.exported': 543.2 },
      },
      absent: { inverter_modbus: ['measure_power.pv3', 'measure_voltage.3'] },
    },
    {
      name: 'SPH (device type code in holding 43)',
      unit: SPH,
      family: 'storage',
      expect: {
        inverter_modbus: {
          'measure_power.dc_solar': 2000, 'measure_power.ac_inverter': 1800, meter_power: 250, 'meter_power.today': 10,
        },
        battery_modbus: {
          measure_power: -500, measure_battery: 55, measure_temperature: 24, 'meter_power.charged': 80,
        },
        meter_modbus: { measure_power: 200, 'meter_power.imported': 111.1, 'meter_power.exported': 222.2 },
      },
    },
    {
      name: 'TL3-X (family from the input range)',
      unit: TL3,
      family: 'tl3',
      expect: { inverter_modbus: { measure_power: 3800, meter_power: 9999.9 } },
      absent: { inverter_modbus: ['measure_power.ac_inverter'] },
      unpairable: ['battery_modbus', 'meter_modbus'],
    },
  ];

  for (const unitCase of cases) {
    const {
      server, writes, reads, port,
    } = await serve(unitCase.unit); // eslint-disable-line no-await-in-loop
    try {
      for (const id of DRIVERS) {
        logs.length = 0;
        reads.length = 0;
        const started = await pairAndStart(id, port); // eslint-disable-line no-await-in-loop
        const { captures, errors, asServed } = capturesOf(unitCase.unit);
        const prefix = id.replace(/[^A-Za-z]/g, '');
        t.eq(errors.join('; '), '', `${unitCase.name}: ${id} captures parse from the log`);
        t.ok(asServed, `${unitCase.name}: ${id} captures hold the registers as served`);
        t.ok(captures[`${prefix}PairIdentity`], `${unitCase.name}: ${id} pairing captures its identity registers`);
        if ((unitCase.unpairable || []).includes(id)) {
          t.ok(started === null, `${unitCase.name}: ${id} is not offered`);
          continue;
        }
        if (!unitCase.expect[id]) {
          if (started) stop(started.device);
          continue;
        }
        t.ok(started, `${unitCase.name}: ${id} is offered`);
        if (!started) continue;
        const { device, offer } = started;
        t.eq(offer.store.detected?.family, unitCase.family, `${unitCase.name}: ${id} detected family at pairing`);
        t.ok(Array.isArray(offer.capabilities), `${unitCase.name}: ${id} paired with its capabilities`);
        t.eq(device.migrations.join(' '), '', `${unitCase.name}: ${id} does not migrate right after pairing`);
        t.eq(device.problems.join('; '), '', `${unitCase.name}: ${id} started without problems`);
        // once at pairing (identity, reused by detection), once at the start (detection, reused by identity)
        t.eq(reads.filter((read) => read === '3:0:125').length, 2, `${unitCase.name}: ${id} reads its identity block twice, not four times`);
        for (const [cap, value] of Object.entries(unitCase.expect[id])) {
          t.eq(device.getCapabilityValue(cap), value, `${unitCase.name}: ${id} ${cap}`);
        }
        for (const cap of (unitCase.absent || {})[id] || []) {
          t.ok(!device.hasCapability(cap), `${unitCase.name}: ${id} has no ${cap}`);
        }
        for (const kind of ['PairDetection', 'Identity', 'Detection', 'Poll']) {
          t.ok(captures[`${prefix}${kind}`], `${unitCase.name}: ${id} captures ${kind}`);
        }
        t.eq(JSON.stringify(captures[`${prefix}Poll`]?.values), JSON.stringify(device.values), `${unitCase.name}: ${id} Poll capture holds the values`);
        if (id === 'inverter_modbus' && unitCase.unit === MIN_XH) {
          writes.length = 0;
          const control = brand.pointMap[id].controls[0];
          await device.writeControl(control, { target_power: 2500 }); // eslint-disable-line no-await-in-loop
          t.eq(JSON.stringify(writes), '[[3,50]]', `${unitCase.name}: a 2500 W limit writes 50 % to holding 3`);
          unitCase.unit.holding[3] = 100; // the inverter restarted
          await device.poll(); // eslint-disable-line no-await-in-loop
          t.eq(JSON.stringify(writes), '[[3,50],[3,50]]', `${unitCase.name}: a limit lost in a restart is written again`);
          await device.writeControl(control, { target_power: 5000 }); // eslint-disable-line no-await-in-loop
          t.eq(JSON.stringify(writes[2]), '[3,100]', `${unitCase.name}: the rated power writes "not limited"`);
          await device.poll(); // eslint-disable-line no-await-in-loop
          t.eq(writes.length, 3, `${unitCase.name}: no limit is reapplied once unlimited`);
          await exportAndStatus(t, unitCase, device, writes); // eslint-disable-line no-await-in-loop

          // off for the night: power 0 rather than the last reading, one logged failure per hour
          const { readBlocks } = device;
          device.readBlocks = async () => {
            throw Error('connect ECONNREFUSED');
          };
          for (let n = 0; n < 6; n += 1) await device.poll(); // eslint-disable-line no-await-in-loop
          t.ok(!device.getAvailable(), `${unitCase.name}: unreachable makes the inverter unavailable`);
          t.eq(device.getCapabilityValue('measure_power'), 0, `${unitCase.name}: unreachable sets solar power to 0`);
          t.eq(device.getCapabilityValue('measure_power.pv1'), 0, `${unitCase.name}: unreachable sets string power to 0`);
          t.eq(device.getCapabilityValue('measure_efficiency'), null, `${unitCase.name}: unreachable clears the efficiency`);
          t.eq(device.problems.filter((line) => line.includes('failed:')).length, 3, `${unitCase.name}: failed polls are logged until unavailable`);

          // gone at (next to) 0 W: asleep, available, until a day has passed; not a hybrid
          const fail = async () => {
            throw Error('connect ECONNREFUSED');
          };
          device.readBlocks = readBlocks;
          await device.poll(); // eslint-disable-line no-await-in-loop
          t.ok(device.getAvailable(), `${unitCase.name}: available again once it answers`);
          t.eq(device.getStoreValue('outage'), null, `${unitCase.name}: answering ends the outage`);
          await device.setCapabilityValue('measure_power', 10); // eslint-disable-line no-await-in-loop
          device.readBlocks = fail;
          for (let n = 0; n < 3; n += 1) await device.poll(); // eslint-disable-line no-await-in-loop
          t.ok(!device.getAvailable(), `${unitCase.name}: a hybrid gone at 10 W is a fault, not asleep`);
          device.readBlocks = readBlocks;
          await device.poll(); // eslint-disable-line no-await-in-loop
          const { detected } = device;
          await device.setStoreValue('detected', { ...detected, hasBattery: false }); // eslint-disable-line no-await-in-loop
          await device.setCapabilityValue('measure_power', 10); // eslint-disable-line no-await-in-loop
          device.readBlocks = fail;
          for (let n = 0; n < 6; n += 1) await device.poll(); // eslint-disable-line no-await-in-loop
          t.ok(device.getAvailable(), `${unitCase.name}: a PV-only inverter gone at 10 W stays available`);
          t.eq(device.getCapabilityValue('measure_power'), 0, `${unitCase.name}: asleep sets solar power to 0`);
          t.eq(device.getCapabilityValue('running_state'), 'standby', `${unitCase.name}: asleep shows standby`);
          t.eq(device.getCapabilityValue('measure_voltage.pv1'), null, `${unitCase.name}: asleep clears the string voltage`);
          // a restart: the stored outage, not unreachable's 0 W, decides; a day old makes it unavailable
          await device.setStoreValue('outage', { ...device.getStoreValue('outage'), since: Date.now() - 24 * 60 * 60 * 1000 }); // eslint-disable-line no-await-in-loop
          device.failures = 0;
          for (let n = 0; n < 3; n += 1) await device.poll(); // eslint-disable-line no-await-in-loop
          t.ok(!device.getAvailable(), `${unitCase.name}: asleep for a day makes it unavailable, also after a restart`);
          await device.setStoreValue('detected', detected); // eslint-disable-line no-await-in-loop
          device.readBlocks = readBlocks;
          device.problems.length = 0;
        }
        if (id === 'battery_modbus' && unitCase.unit === MIN_XH) await legacyControl(t, unitCase, device, writes);
        stop(device);
      }
    } finally {
      server.close();
    }
  }
  await vppControl(t);
  await packPowerControl(t);
  await vppExport(t);
  await vppVersionZero(t);
  await edgeCases(t);
  await timeoutRetry(t);
  await holdOff(t);
  homey.app.pool.destroy();
};
