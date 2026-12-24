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
 * AC side of a battery behind a DC-coupled hybrid inverter, and AC energy from DC counters. One
 * file, kept identical (apart from the licence header) in com.growatt, com.foxess, com.solarwatt,
 * com.sungrowpower, com.huawei.solar and com.solaredge.
 *
 * solar AC - battery AC = the inverter's AC power, so solar and battery add up to the inverter.
 */

const { monotonic } = require('./deviceHelpers');

/** Up to this DC power (W) the battery idles: some read a few watts then, not 0. */
const IDLE_W = 10;
/** Below this DC power (W) a sample says nothing about the AC/DC ratio. */
const RATIO_FLOOR_W = 20;
/** Charging from the grid at least this much (W) with no AC coming in: the AC reading is unsigned or skewed. */
const GRID_CHARGE_MARGIN_W = 200;
/** The ratio is stored at most this often. */
const SAVE_INTERVAL = 15 * 60 * 1000;

/** Per flow: the ratio before the first sample, and its range. Grid charging takes more AC than DC. */
const RATIOS = {
  charged: { initial: 1, max: 1.25 },
  discharged: { initial: 0.95, max: 1 },
  solar: { initial: 0.97, max: 1 },
};

const finite = Number.isFinite;
const round3 = (value) => Math.round(value * 1000) / 1000;

/**
 * Battery power on the AC side in W, > 0 charging. Idle on DC is 0, so the inverter's own use is
 * not the battery's; the direction is that of DC and discharge is at most the DC power.
 * @param {object} p
 * @param {number} p.ac AC output of the inverter, signed: < 0 while charging from the grid
 * @param {number} p.battery battery DC power, > 0 charging
 * @param {number} p.solar solar power on the AC side (solarAC.js)
 * @param {number} [p.pv] DC power of the strings
 * @returns {number|undefined} undefined when it cannot be determined; unrounded
 */
const batteryAC = ({
  ac, battery, solar, pv,
}) => {
  if (![ac, battery, solar].every(finite)) return undefined;
  if (Math.abs(battery) <= IDLE_W) return 0;
  const power = solar - ac;
  if (battery < 0) return Math.min(0, Math.max(battery, power));
  if (finite(pv) && ac >= 0 && battery - Math.max(0, pv) > GRID_CHARGE_MARGIN_W) return undefined;
  return Math.max(0, power);
};

/** AC/DC state of one counter, in memory; the ratio also in the store. */
const stateOf = (device, capability, flow) => {
  if (!device.acEnergy) device.acEnergy = new Map(); // eslint-disable-line no-param-reassign
  if (!device.acEnergy.has(capability)) {
    const stored = device.getStoreValue(`${capability}Ratio`);
    device.acEnergy.set(capability, {
      ratio: finite(stored) ? stored : RATIOS[flow].initial, savedAt: 0, ac: 0, dc: 0,
    });
  }
  return device.acEnergy.get(capability);
};

const shown = (device, capability) => {
  const value = device.hasCapability(capability) ? device.getCapabilityValue(capability) : null;
  return finite(value) ? value : undefined;
};

/**
 * Lifetime AC energy (kWh) from a lifetime DC counter: its growth times the AC/DC ratio of the
 * power samples since it last grew. Continues from the capability's value, so without a jump where
 * it showed DC before; a new device starts at the DC counter. Growth during a gap or restart counts
 * with the last ratio. Capability values persist (user-confirmed), so both counters are read back.
 * @param {Homey.Device} device
 * @param {object} p
 * @param {string} p.capability the AC counter
 * @param {string} p.dcCapability the DC counter
 * @param {'charged'|'discharged'|'solar'} p.flow
 * @param {number} p.reading the DC counter in kWh
 * @param {number} [p.acPower] AC power of this flow in W, >= 0
 * @param {number} [p.dcPower] DC power of this flow in W, >= 0
 * @returns {Promise<{ ac: number, dc: number }|undefined>} undefined without a reading
 */
const acEnergy = async (device, {
  capability, dcCapability, flow, reading, acPower, dcPower,
}) => {
  const state = stateOf(device, capability, flow);
  const { max } = RATIOS[flow];
  const sample = finite(acPower) && dcPower >= RATIO_FLOOR_W;
  if (sample) {
    state.ac += Math.max(0, acPower);
    state.dc += dcPower;
  }
  if (!finite(reading)) return undefined;
  if (state.dcTotal === undefined) {
    state.dcTotal = shown(device, dcCapability);
    state.acTotal = shown(device, capability);
  }
  const dcTotal = await monotonic(device, dcCapability, reading);
  if (state.acTotal === undefined) state.acTotal = dcTotal;
  const growth = state.dcTotal === undefined ? 0 : dcTotal - state.dcTotal;
  state.dcTotal = dcTotal;
  if (growth > 0) {
    if (state.dc > 0) state.ratio = Math.min(max, state.ac / state.dc);
    state.acTotal += growth * state.ratio;
    // the running sample also belongs to the next step
    state.ac = sample ? Math.max(0, acPower) : 0;
    state.dc = sample ? dcPower : 0;
    if (Math.abs(Date.now() - state.savedAt) >= SAVE_INTERVAL) {
      state.savedAt = Date.now();
      await device.setStoreValue(`${capability}Ratio`, round3(state.ratio));
    }
  }
  return { ac: round3(state.acTotal), dc: dcTotal };
};

/**
 * Today's AC energy: the growth of the AC counter since the day's DC counter started. That one
 * resets at midnight on the unit's clock; the AC energy of a day is never more than its DC energy,
 * so a higher figure means a new day.
 * @param {Homey.Device} device
 * @param {object} p
 * @param {string} p.capability the capability that shows it, also the store key prefix
 * @param {number} p.acTotal the lifetime AC counter (acEnergy)
 * @param {number} p.dcToday today's DC energy
 * @param {number} [p.ratio] AC/DC ratio of the energy already counted today at the first reading
 */
const acToday = async (device, {
  capability, acTotal, dcToday, ratio = RATIOS.solar.initial,
}) => {
  if (!finite(acTotal) || !finite(dcToday)) return undefined;
  const key = `${capability}Start`;
  const start = device.getStoreValue(key);
  // two counters of 0.1 kWh each, not always updated together
  const newDay = !finite(start) || acTotal < start || acTotal - start > dcToday + 0.15;
  const from = newDay ? round3(acTotal - (dcToday * ratio)) : start;
  if (newDay) await device.setStoreValue(key, from);
  return round3(Math.min(dcToday, Math.max(0, acTotal - from)));
};

/** Read a calculated counter's state back from its capability: it was not counted by acEnergy() until now. */
const forgetCounter = (device, capability) => {
  device.acEnergy?.delete(capability);
};

/** Show a hardware counter as it is, one that monotonic() has not followed before: no offset, no fall. */
const adoptCounter = async (device, capability, reading) => {
  if (!device.counterLast) device.counterLast = new Map(); // eslint-disable-line no-param-reassign
  device.counterLast.set(capability, { value: reading, offset: 0, savedAt: Date.now() });
  device.falling?.delete(capability);
  await device.setStoreValue(`${capability}Last`, reading);
  await device.setStoreValue(`${capability}Offset`, 0);
};

/**
 * The DC counter now adds up other batteries: show it as it is and count on from there, so their
 * lifetime energy does not count as growth. The AC counter continues.
 */
const adoptDcCounter = async (device, {
  capability, dcCapability, flow, reading,
}) => {
  const state = stateOf(device, capability, flow);
  if (state.acTotal === undefined) state.acTotal = shown(device, capability) ?? reading;
  state.dcTotal = reading;
  await adoptCounter(device, dcCapability, reading);
};

/**
 * Whether a lifetime counter reads the hardware's own counter ('ac') or is calculated from the DC
 * one ('dc'); kept in the store as `<capability>Side`. A hardware counter is shown as it is (the
 * user's rule: no difference with the unit), a calculated one continues from the shown value.
 * A reading of 0 while the capability shows more is no reading (monotonic()): not adopted.
 * @param {'ac'|'dc'} side
 * @param {number} [reading] the hardware counter, with side 'ac'
 * @returns {Promise<boolean>} whether the side changed
 */
const changeSide = async (device, capability, side, reading) => {
  const key = `${capability}Side`;
  if (device.getStoreValue(key) === side) return false;
  if (side === 'ac' && !(reading > 0) && shown(device, capability) > 0) return false;
  if (side === 'ac') await adoptCounter(device, capability, reading);
  else forgetCounter(device, capability);
  await device.setStoreValue(key, side);
  return true;
};

const watts = (value) => (finite(value) ? Math.round(value) : undefined);

/** The AC and DC figures of the battery's two directions, for acEnergy(). */
const batteryFlows = (flow) => {
  const ac = batteryAC(flow);
  const dc = flow.battery;
  const known = finite(ac);
  return {
    charged: { acPower: known ? Math.max(0, ac) : undefined, dcPower: Math.max(0, dc) },
    discharged: { acPower: known ? Math.max(0, -ac) : undefined, dcPower: Math.max(0, -dc) },
  };
};

/**
 * The power and energy decoders of a Modbus battery, on the AC side with the DC side next to it.
 * `side(device)` 'dc': no AC figure on this unit, the DC side in the main capabilities.
 * @param {object} p
 * @param {function(Map, Homey.Device): object} p.flow the parameters of batteryAC()
 * @param {function(Map, Homey.Device): number} p.charged DC counter in kWh
 * @param {function(Map, Homey.Device): number} p.discharged DC counter in kWh
 * @param {function(Homey.Device): 'ac'|'dc'} [p.side]
 */
const batteryDecoders = ({
  flow, charged, discharged, side = () => 'ac',
}) => {
  const counter = (direction, read) => async (regs, device) => {
    const capability = `meter_power.${direction}`;
    const reading = read(regs, device);
    if (side(device) === 'dc') return finite(reading) ? monotonic(device, capability, reading) : undefined;
    const counted = await acEnergy(device, {
      capability, dcCapability: `meter_power.dc_${direction}`, flow: direction, reading, ...batteryFlows(flow(regs, device))[direction],
    });
    return counted?.ac;
  };
  // after the AC counter of the same poll, which counted it
  const dcCounter = (direction, read) => (regs, device) => (finite(read(regs, device))
    ? device.acEnergy?.get(`meter_power.${direction}`)?.dcTotal : undefined);
  return {
    measure_power: (regs, device) => {
      const values = flow(regs, device);
      return watts(side(device) === 'dc' ? values.battery : batteryAC(values));
    },
    'measure_power.dc_battery': (regs, device) => watts(flow(regs, device).battery),
    'meter_power.charged': counter('charged', charged),
    'meter_power.discharged': counter('discharged', discharged),
    'meter_power.dc_charged': dcCounter('charged', charged),
    'meter_power.dc_discharged': dcCounter('discharged', discharged),
  };
};

/**
 * The solar energy decoders of a Modbus inverter. Side 'ac': its AC counter is the solar yield.
 * Side 'dc' (with a battery that counter includes discharge): the DC counter, converted to AC.
 * @param {object} p
 * @param {function(Homey.Device): 'ac'|'dc'|undefined} p.side
 * @param {{ ac: function, dc: function }} p.total a reader in kWh per side
 * @param {{ ac: function, dc: function }} [p.today] the same for the day
 * @param {function(Map, Homey.Device): { ac: number, dc: number }} p.power solar power per side in W
 */
const solarDecoders = ({
  side, total, today, power,
}) => ({
  meter_power: async (regs, device) => {
    const counted = side(device);
    const reading = counted && total[counted](regs, device);
    if (!finite(reading)) return undefined;
    if (counted === 'ac') {
      // a device from before `meter_powerSide` already shows this counter
      if (device.getStoreValue('meter_powerSide')) await changeSide(device, 'meter_power', 'ac', reading);
      else await device.setStoreValue('meter_powerSide', 'ac');
      return monotonic(device, 'meter_power', reading);
    }
    await changeSide(device, 'meter_power', 'dc');
    const { ac, dc } = power(regs, device);
    const result = await acEnergy(device, {
      capability: 'meter_power', dcCapability: 'meter_power.dc_solar', flow: 'solar', reading, acPower: ac, dcPower: dc,
    });
    return result.ac;
  },
  ...(today ? {
    'meter_power.today': async (regs, device) => {
      const counted = side(device);
      const reading = counted && today[counted](regs, device);
      if (!finite(reading) || counted === 'ac') return finite(reading) ? reading : undefined;
      const state = device.acEnergy?.get('meter_power');
      return acToday(device, {
        capability: 'meter_power.today', acTotal: state?.acTotal, dcToday: reading, ratio: state?.ratio,
      });
    },
  } : {}),
  'meter_power.dc_solar': (regs, device) => (side(device) === 'dc' && finite(total.dc(regs, device))
    ? device.acEnergy?.get('meter_power')?.dcTotal : undefined),
});

module.exports = {
  batteryAC, batteryFlows, acEnergy, acToday, forgetCounter, adoptCounter, adoptDcCounter, changeSide, batteryDecoders, solarDecoders,
};
