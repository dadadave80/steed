# Reading Bay telemetry

This package accepts a timestamped log of horizontal positions. It cannot connect to a vehicle, issue commands, verify device identity or authorize a flight.

The mapping uses the [MAVLink common GLOBAL_POSITION_INT message, ID 33](https://mavlink.io/en/messages/common.html#GLOBAL_POSITION_INT). Pass each decoded record to `fromMavlink({ id: 33, lat, lon, time_boot_ms }, fixValid)`. The adapter preserves integer WGS84 latitude and longitude in ten-millionths of a degree, and milliseconds from the source boot clock. The recorder must establish fix validity, source identity and launch clock separately. The message alone cannot establish those facts.

`mapFlight({ frame: BAY_FRAME.id, launchMs, observations })` requires 16 observations on one clock at 30,000 ms intervals beginning exactly at launch. Missing observations, repeated slots, wrong units, a changed frame, invalid fixes, a clock wrap or reboot require a new recording. The function never fills gaps. The signed handoff and device checks belong to the agreement layer.

The fixed local grid `steed.bay.v1` has origin 37.8500000° N, 122.4600000° W. Scale longitude differences by 88,011 m per degree east and latitude differences by 110,994 m per degree north. Round each axis to integer metres, with half ties away from zero. The accepted range is ±25,000 m. This is a local simulation projection. It makes no claim about actual flight clearance, altitude, obstacle avoidance or positions between observations.
