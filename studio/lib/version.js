// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

// Fixed facts the studio needs before it has talked to the daemon. Values mirror contracts/project.json; the
// studio is a static page and cannot read that file at run time, so a unit test keeps them in step.

export const STUDIO_VERSION = '0.1.0';
export const CONTRACTS_VERSION = 1;

// The one Twinise link in the studio, opened only by a click. `utm_content` names this surface and nothing else
// (owner decision 5 and change request CR2): no user, device, version or machine data is ever added.
export const TWINISE_CTA = 'https://twinise.com/?utm_source=twinlet&utm_medium=oss&utm_campaign=powered-by&utm_content=app-about';
export const OSM_COPYRIGHT = 'https://www.openstreetmap.org/copyright';

export const SERIAL_RING_LINES = 5000;
export const DEFAULT_BAUD = 115200;
export const BAUD_RATES = [300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 74880, 115200, 230400, 460800, 921600];
export const AGENT_COMMAND = 'claude mcp add twinlet -- twinlet mcp';
