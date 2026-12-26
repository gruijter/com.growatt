'use strict';

/* Battery and hybrid solar on the AC side (lib/batteryAC.js): the guards, the energy counted from
   the DC counters, and per battery type a recorded side with matching titles and tile order. */

const batteryLib = require('../../lib/batteryAC');
const { batteryTitle, DC_BATTERY_CAPABILITIES } = require('../../lib/batteryTitles');
const growattMap = require('../../lib/growattMap');
const { deviceTitles } = require('../../lib/capabilityTitles');
const manifest = require('../../app.json');

const { batteryAC, acEnergy, changeSide } = batteryLib;
const SETTINGS = { nominalPower: 5000, efficiency: 98 };

const TILE_ORDER = [
  'measure_power', 'measure_power.dc_battery', 'measure_battery', 'battery_charging_state', 'meter_power.charged', 'meter_power.discharged',
  'meter_power.dc_charged', 'meter_power.dc_discharged', 'measure_temperature', 'measure_soh', 'alarm_problem', 'alarm_connectivity',
];

const fakeDevice = (values = {}, store = {}) => ({
  values,
  store,
  hasCapability: () => true,
  getCapabilityValue: (cap) => values[cap] ?? null,
  getStoreValue: (key) => store[key] ?? null,
  setStoreValue: async (key, value) => {
    store[key] = value; // eslint-disable-line no-param-reassign
  },
  log: () => {},
  error: () => {},
});

const guards = (t) => {
  const ac = (values) => {
    const watts = batteryAC(values);
    return watts === undefined ? undefined : Math.round(watts);
  };
  t.eq(ac({
    ac: 0, battery: -200, solar: 0, pv: 0,
  }), 0, 'inverter awake at 0 W: its own use is no discharge');
  t.eq(ac({
    ac: 960, battery: -1000, solar: 0, pv: 0,
  }), -960, 'discharging: what leaves the inverter');
  t.eq(ac({
    ac: 500, battery: 0, solar: 480, pv: 500,
  }), 0, 'idle on DC is idle on AC');
  t.eq(ac({
    ac: 1200, battery: -1000, solar: 0, pv: 0,
  }), -1000, 'never more discharge than on DC');
  t.eq(ac({
    ac: -1050, battery: 1000, solar: 0, pv: 0,
  }), 1050, 'grid charging takes more AC than DC');
  t.eq(ac({
    ac: 1050, battery: 1000, solar: 0, pv: 0,
  }), undefined, 'grid charging with an unsigned AC power: no value');
  t.eq(ac({
    ac: undefined, battery: 1000, solar: 0, pv: 0,
  }), undefined, 'no AC power: no value');
};

const energy = async (t) => {
  const counter = (reading, acPower, dcPower) => ({
    capability: 'meter_power.discharged', dcCapability: 'meter_power.dc_discharged', flow: 'discharged', reading, acPower, dcPower,
  });
  const show = (device, result) => Object.assign(device.values, { 'meter_power.discharged': result.ac, 'meter_power.dc_discharged': result.dc });

  // an existing device: showed the DC counter
  const device = fakeDevice({ 'meter_power.discharged': 100 });
  let result = await acEnergy(device, counter(100, 0, 150));
  t.eq(`${result.ac} ${result.dc}`, '100 100', 'starts at the shown value, the DC counter next to it');
  show(device, result);
  result = await acEnergy(device, counter(101, 0, 150));
  t.eq(`${result.ac} ${result.dc}`, '100 101', 'own use only: DC grows, AC does not');
  show(device, result);
  await acEnergy(device, counter(101, 900, 1000));
  await acEnergy(device, counter(101, 900, 1000));
  result = await acEnergy(device, counter(102, 900, 1000));
  t.ok(result.ac > 100.6 && result.ac < 100.9, `growth times the AC/DC ratio (${result.ac})`);
  show(device, result);

  // a restart, with a gap in which the battery discharged 2 kWh
  const restarted = fakeDevice(device.values, { ...device.store, 'meter_power.dischargedRatio': 0.9 });
  result = await acEnergy(restarted, counter(104, undefined, undefined));
  t.eq(result.ac, Math.round((device.values['meter_power.discharged'] + 1.8) * 1000) / 1000, 'a gap over a restart counts with the stored ratio');
  t.eq(result.dc, 104, 'and the DC counter equals the hardware');

  // a hardware counter
  const own = fakeDevice({ 'meter_power.charged': 50 }, { 'meter_power.chargedOffset': 7 });
  await changeSide(own, 'meter_power.charged', 'ac', 40);
  t.eq(own.store['meter_power.chargedOffset'], 0, 'a hardware counter has no offset');
  t.eq(await changeSide(own, 'meter_power.charged', 'ac', 41), false, 'and is adopted once');
};

const cloud = (t) => {
  const value = (type, cap, data) => growattMap.battery2Map[type][cap][1](data, SETTINGS);
  const min = (pac, ppv, charge, discharge) => ({
    pac, ppv, bdc1ChargePower: charge, bdc1DischargePower: discharge,
  });
  t.eq(value('min', 'measure_power', min(0, 0, 0, 200)), 0, 'min: own use is no discharge');
  t.eq(value('min', 'measure_power.dc_battery', min(0, 0, 0, 200)), -200, 'min: and still seen on DC');
  t.eq(value('min', 'battery_charging_state', min(0, 0, 0, 200)), 'discharging', 'min: the state follows DC');
  t.eq(value('min', 'measure_power', min(-1050, 0, 1000, 0)), 1050, 'min: grid charging');
  const sph = {
    pac: 0, acChargePower: 1050, ppv: 0, pcharge1: 1000, pdischarge1: 0,
  };
  t.eq(value('sph', 'measure_power', sph), 1050, 'sph: grid charging has its own field');
  t.eq(value('spa', 'measure_power', { ...sph, ppv: undefined }), 1050, 'spa: its own AC charge power');
  t.eq(value('spa', 'measure_power', { pac: 700, acChargePower: 0, pdischarge1: 740 }), -700, 'spa: its own AC output');
  t.eq(value('spa', 'measure_power', {
    pac: 0.3, acChargePower: 0, pcharge1: 0, pdischarge1: 0,
  }), 0, 'spa: idle on DC is idle on AC');
  t.eq(value('storage', 'measure_power', { pCharge: 500, pDischarge: 0 }), 500, 'storage: the documented fields');
  t.eq(value('storage', 'battery_charging_state', { pCharge: 0, pDischarge: 500 }), 'discharging', 'storage: and its state');
  t.eq(growattMap.inverter2Map.storage.measure_power[1]({ ppv: 700, outPutPower: 498 }, SETTINGS), 700, 'storage: solar power without pac');
  for (const id of ['measure_power', 'measure_power.dc_solar']) {
    t.eq(growattMap.inverter2Map.storage[id][1]({ ppv: 1063, ppv2: 262 }, SETTINGS), 1325, `storage: ${id} is PV1 + PV2`);
  }
  const spf = {
    pCharge: 0, pDischarge: 0, pBat: 102, eDischargeTotal: 0, eBatDisChargeTotal: 206.9, temperature: 0, invTemperature: 26.6,
  };
  t.eq(value('storage', 'measure_power', spf), -102, 'SPF: discharging');
  t.eq(value('storage', 'battery_charging_state', spf), 'discharging', 'SPF: and its state');
  t.eq(value('storage', 'measure_power', { ...spf, pBat: -1176 }), 1176, 'SPF: charging');
  t.eq(value('storage', 'measure_power', { ...spf, pBat: 0 }), 0, 'SPF: idle');
  t.eq(value('storage', 'meter_power.discharged', spf), 206.9, 'SPF: discharged energy');
  t.eq(value('storage', 'meter_power.discharged', { eDischargeTotal: 5 }), 5, 'storage: the documented counter');
  t.eq(growattMap.inverter2Map.storage.measure_temperature[1](spf), 26.6, 'SPF: temperature');
  t.eq(growattMap.inverter2Map.storage.measure_temperature[1]({ temperature: 31 }), 31, 'storage: the documented temperature');
  t.eq(growattMap.hasBatteryHistory({ eChargeTotal: 0, eDischargeTotal: 0, eBatDisChargeTotal: 206.9 }), true, 'SPF: has a battery without a BMS');
  t.eq(deviceTitles('storage', true).measure_power.en, 'Solar power (DC)', 'storage: titled DC');
  for (const type of ['storage', 'sph-s']) {
    t.eq(deviceTitles(type, true).meter_power.en, 'Solar energy (DC)', `${type}: solar energy on DC, as its battery`);
    t.eq(deviceTitles(type, false).meter_power.en, 'Solar energy (AC)', `${type}: AC without a battery`);
  }
  t.eq(growattMap.inverterEfficiency({
    pac: 950, ppv: 2000, bdc1ChargePower: 0, pcharge1: 1000,
  }, SETTINGS), 95, 'sph-s: the efficiency uses the documented battery fields');
  t.eq(value('spa', 'meter_power.charged', { acChargeEnergyTotal: 12.3, echarge1Total: 11 }), 12.3, 'spa: its own AC counter');
  t.eq(value('sph-s', 'measure_power', { pcharge1: 300, pdischarge1: 0 }), 300, 'sph-s: the documented fields');
  t.eq(value('wit', 'measure_battery', { soc: 55 }), 55, 'wit: the documented field');
};

/** A MIN TL-XH over Modbus (input registers): the AC power 3023 is signed. */
const modbus = (t) => {
  const { inverter_modbus: inverter, battery_modbus: battery } = require('../../lib/modbusBrand').pointMap; // eslint-disable-line global-require
  const { INPUT } = require('../../lib/registers'); // eslint-disable-line global-require
  const regs = (values) => new Map(Object.entries(values).flatMap(([address, watts]) => [
    [INPUT + Number(address), ((watts * 10) >>> 16) & 0xffff], [INPUT + Number(address) + 1, (watts * 10) & 0xffff]])); // eslint-disable-line no-bitwise
  const device = {
    detected: { family: 'tlx', hasBattery: true, ratedPower: 5000 }, base: 0, getSettings: () => ({}), getSetting: () => undefined, driver: {},
  };
  const gridCharge = regs({
    3001: 0, 3023: -1050, 3178: 0, 3180: 1000,
  });
  t.eq(inverter.capabilities['measure_power.ac_inverter'](gridCharge, device), -1050, 'Modbus: grid charging is negative at the inverter');
  t.eq(battery.capabilities.measure_power(gridCharge, device), 1050, 'Modbus: and charges the battery on AC');
  const ownUse = regs({
    3001: 0, 3023: 0, 3178: 200, 3180: 0,
  });
  t.eq(battery.capabilities.measure_power(ownUse, device), 0, 'Modbus: own use is no discharge');
};

/** Fails when a type has no recorded side, or shows a side its title does not. */
const sides = (t) => {
  const driver = manifest.drivers.find((item) => item.id === 'battery2');
  for (const [type, map] of Object.entries(growattMap.battery2Map)) {
    const caps = Object.keys(map);
    const side = growattMap.batterySide(type);
    const dc = DC_BATTERY_CAPABILITIES.filter((cap) => caps.includes(cap));
    t.eq(dc.length, side === 'ac' ? 3 : 0, `${type} (${side}): the DC capabilities only next to AC ones`);
    t.eq(JSON.stringify(caps), JSON.stringify(TILE_ORDER.filter((cap) => caps.includes(cap))), `${type}: tile order as the sister apps`);
  }
  for (const cap of DC_BATTERY_CAPABILITIES) {
    t.eq(JSON.stringify(driver.capabilitiesOptions[cap].title), JSON.stringify(batteryTitle(cap)), `${cap}: titled DC`);
  }
};

module.exports = async (t) => {
  guards(t);
  await energy(t);
  cloud(t);
  modbus(t);
  sides(t);
};
