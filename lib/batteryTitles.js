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

// Titles of a battery's power and energy with the side they are on, as solarTitles.js. AC is the
// aim; DC in the main capabilities only where the battery gives nothing else. One file, kept
// identical (apart from the licence header) in com.growatt, com.foxess, com.solarwatt,
// com.sungrowpower, com.huawei.solar and com.solaredge.

const SIDE_MARKER = {
  ac: {
    es: 'CA', fr: 'CA', it: 'CA', default: 'AC',
  },
  dc: {
    es: 'CC', fr: 'CC', it: 'CC', default: 'DC',
  },
};

const POWER = {
  en: 'Battery power',
  nl: 'Batterijvermogen',
  da: 'Batterieffekt',
  de: 'Batterieleistung',
  es: 'Potencia de la batería',
  fr: 'Puissance de la batterie',
  it: 'Potenza della batteria',
  no: 'Batterieffekt',
  sv: 'Batterieffekt',
  pl: 'Moc baterii',
  ru: 'Мощность батареи',
  ko: '배터리 전력',
  ar: 'قدرة البطارية',
};
const CHARGED = {
  en: 'Charged energy',
  nl: 'Geladen energie',
  da: 'Opladet energi',
  de: 'Geladene Energie',
  es: 'Energía cargada',
  fr: 'Énergie chargée',
  it: 'Energia caricata',
  no: 'Ladet energi',
  sv: 'Laddad energi',
  pl: 'Pobrana energia',
  ru: 'Заряженная энергия',
  ko: '충전된 에너지',
  ar: 'الطاقة المشحونة',
};
const DISCHARGED = {
  en: 'Discharged energy',
  nl: 'Ontladen energie',
  da: 'Afladet energi',
  de: 'Entladene Energie',
  es: 'Energía descargada',
  fr: 'Énergie déchargée',
  it: 'Energia scaricata',
  no: 'Utladet energi',
  sv: 'Urladdad energi',
  pl: 'Oddana energia',
  ru: 'Разряженная энергия',
  ko: '방전된 에너지',
  ar: 'الطاقة المفرغة',
};

const MAIN = { measure_power: POWER, 'meter_power.charged': CHARGED, 'meter_power.discharged': DISCHARGED };
const DC = {
  'measure_power.dc_battery': POWER, 'meter_power.dc_charged': CHARGED, 'meter_power.dc_discharged': DISCHARGED,
};

/** The DC capabilities next to the AC ones; left out where the main ones are DC. */
const DC_BATTERY_CAPABILITIES = Object.keys(DC);

const marked = (base, side) => Object.fromEntries(Object.entries(base)
  .map(([locale, text]) => [locale, `${text} (${SIDE_MARKER[side][locale] || SIDE_MARKER[side].default})`]));

/**
 * The title of a battery capability.
 * @param {string} cap a main capability, or one of DC_BATTERY_CAPABILITIES
 * @param {'ac'|'dc'} [side] of a main capability
 */
const batteryTitle = (cap, side) => (DC[cap] ? marked(DC[cap], 'dc') : marked(MAIN[cap], side));

/** Capability options with the titles of the main capabilities, for a device on `side`. */
const batteryTitles = (side) => Object.fromEntries(Object.keys(MAIN).map((cap) => [cap, { title: batteryTitle(cap, side) }]));

module.exports = { batteryTitle, batteryTitles, DC_BATTERY_CAPABILITIES };
