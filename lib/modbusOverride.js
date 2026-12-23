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
 * Who controls a local Modbus device, Homey or another writer, and the target power mode. Used by
 * the point maps. One file, kept identical (apart from the licence header) in com.solarwatt,
 * com.solaredge, com.foxess, com.growatt, com.sungrowpower and com.huawei.solar.
 */

const { addWords } = require('./registers');

/**
 * Whether the device may have dropped what this app wrote at `address` by itself: no write for
 * `lapseMs` (its watchdog), or none since this app started. Never without a `lapseMs`.
 */
const lapsed = (device, address, lapseMs) => lapseMs > 0
  && !(Date.now() - (device.writeTimes?.[address] || 0) < lapseMs);

/**
 * Registers something else changed since this app wrote them before `since`, as "address=value".
 * Empty while a control of ours ran during the read, which may have caught it halfway. A register
 * the device may have reset itself (lapsed) does not count.
 * @param {object} readers address -> (regs) => value, in the unit the write used
 * @param {number} [lapseMs] the device's watchdog, see lapsed()
 */
const changedSince = (regs, device, readers, since, lapseMs) => {
  if (device.controlsRunning > 0 || device.controlEndedAt >= since) return [];
  const written = device.getStoreValue('writtenRegisters') || {};
  return Object.entries(readers).filter(([address, read]) => {
    const entry = written[address];
    if (!entry || entry.at >= since || lapsed(device, address, lapseMs)) return false;
    const value = read(regs);
    return value !== undefined && value !== entry.value;
  }).map(([address, read]) => `${address}=${read(regs)}`);
};

/**
 * Run a series of writes outside ModbusDevice.writeControl (keep-alive, reapply, release), so a poll
 * that reads in between proves no override. Not around handOverIfOverridden(), which looks for one.
 */
const whileWriting = async (device, task) => {
  const { controlsRunning = 0 } = device;
  Object.assign(device, { controlsRunning: controlsRunning + 1 });
  try {
    return await task();
  } finally {
    Object.assign(device, { controlsRunning: device.controlsRunning - 1, controlEndedAt: Date.now() });
  }
};

/**
 * Whether something else (e.g. the brand's app or an energy manager) changed a register this app wrote.
 * Latched, as the other value may last only seconds; cleared when the user controls the device
 * again or this app stops controlling it (ModbusDevice.noteWrites).
 */
const controlOverridden = (regs, device, readers, lapseMs) => {
  const changed = changedSince(regs, device, readers, device.pollStartedAt, lapseMs).length > 0;
  if (changed && !device.getStoreValue('controlOverridden')) {
    device.onControlOverridden().catch((error) => device.error(error));
  }
  return changed || Boolean(device.getStoreValue('controlOverridden'));
};

/**
 * Keep-alive read-back before rewriting. Returns true, and latches the alarm, when another
 * writer changed our registers: then hand over rather than undo its value.
 */
const handOverIfOverridden = async (client, device, start, count, readers, lapseMs) => {
  const written = device.getStoreValue('writtenRegisters') || {};
  if (!Object.keys(readers).some((address) => written[address])) return false;
  const since = Date.now();
  const regs = addWords(new Map(), start, await client.readRegisters(start, count));
  // what the device holds after its watchdog ran out (not verified live), for diagnostics reports
  const gaps = Object.keys(readers).filter((address) => written[address] && lapsed(device, address, lapseMs));
  if (gaps.length) {
    device.log(`rewriting after a gap: ${gaps.map((address) => `${address}=${readers[address](regs)} (wrote ${written[address].value})`).join(', ')}`);
  }
  const changed = changedSince(regs, device, readers, since, lapseMs);
  if (changed.length === 0) return false;
  device.log(`changed by another writer: ${changed.join(', ')}`);
  await device.onControlOverridden();
  return true;
};

/**
 * The target power mode a control write runs under. Moving the target_power slider on its own
 * hands control to Homey, the same way Homey's "Set target power" Flow card does.
 */
const targetPowerMode = (device, values) => {
  if (values.target_power_mode !== undefined) return values.target_power_mode;
  return values.target_power === undefined ? device.getCapabilityValue('target_power_mode') : 'homey';
};

/** After a successful write: switch the mode tile along when the slider took control. */
const showTargetPowerMode = async (device, mode) => {
  if (device.getCapabilityValue('target_power_mode') === mode) return;
  await device.setCapabilityValue('target_power_mode', mode).catch((error) => device.error(error));
};

/** Homey runs the battery: 'homey' mode, and no other writer has taken remote control over since. */
const homeyInControl = (device) => device.getCapabilityValue('target_power_mode') === 'homey'
  && !device.getStoreValue('controlOverridden');

module.exports = {
  changedSince, controlOverridden, handOverIfOverridden, homeyInControl, showTargetPowerMode, targetPowerMode, whileWriting,
};
