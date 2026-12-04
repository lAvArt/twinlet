# 10 · Requests from the eighth UI pass (connection indicator, panel sizes)

Each row is a contract change the studio and the plugin would use; `contracts/` was not touched. Workarounds are in
place today.

| # | To | Request | Workaround now |
| --- | --- | --- | --- |
| U5-1 | WP0/WP9 (contract) | `SerialPort.opened_at` (ms): when the daemon opened the port. The "silent after 10 s" clock should start there | The studio and the plugin remember when they first saw the port open (`openedAt`); after a reload the clock restarts |
| U5-2 | WP0/WP9 + broker | An info marker when the daemon opens a port ("opened"), like "reopened" and "closed" | Same as U5-1 |
| U5-3 | WP0/WP9 + broker | An info marker when the board does not answer the hello challenges ("no answer after N challenges"), so every client says silent at the same moment | **Done (step 3):** the broker writes `link <state>: ...` markers (`link silent: no answer from the board (N challenges sent ...)`); `portActivity` reads them. U5-1 and U5-4 are folded into `10-requests-SERIAL.md` S1 |
| U5-4 | WP0/WP9 (contract) | `SerialPort.hello`: `none` / `waiting` / `ok` with the device id, so a port's link state is not inferred from the ring | Inferred from `device_id`, device status and the ring |
| U5-5 | WP0/WP9 (contract) | `serial.reset {port}` as its own method (class `human`) instead of `serial.open` with `reset: true` for Restart… | `serial.open {port, baud, reset: true}` through the approval path |
