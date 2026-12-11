"""Raspberry Pi 5 40-pin header definition and read-only pinctrl parser."""

import re
from dataclasses import dataclass


@dataclass(frozen=True)
class PinDefinition:
    """Static metadata for a physical pin on the 40-pin Raspberry Pi 5 header."""

    pin: int
    name: str
    bcm: int | None
    category: str
    alt_functions: str


RPI5_HEADER_PINS: list[PinDefinition] = [
    PinDefinition(1, "3V3", None, "power3v3", "3.3V Power"),
    PinDefinition(2, "5V", None, "power5v", "5V Power"),
    PinDefinition(3, "GPIO2", 2, "i2c", "I2C1 SDA"),
    PinDefinition(4, "5V", None, "power5v", "5V Power"),
    PinDefinition(5, "GPIO3", 3, "i2c", "I2C1 SCL"),
    PinDefinition(6, "GND", None, "ground", "Ground"),
    PinDefinition(7, "GPIO4", 4, "gpio", "GPCLK0"),
    PinDefinition(8, "GPIO14", 14, "uart", "UART0 TXD"),
    PinDefinition(9, "GND", None, "ground", "Ground"),
    PinDefinition(10, "GPIO15", 15, "uart", "UART0 RXD"),
    PinDefinition(11, "GPIO17", 17, "gpio", "SPI1 CE1"),
    PinDefinition(12, "GPIO18", 18, "gpio", "PCM CLK / PWM0"),
    PinDefinition(13, "GPIO27", 27, "gpio", "GPIO"),
    PinDefinition(14, "GND", None, "ground", "Ground"),
    PinDefinition(15, "GPIO22", 22, "gpio", "GPIO"),
    PinDefinition(16, "GPIO23", 23, "gpio", "GPIO"),
    PinDefinition(17, "3V3", None, "power3v3", "3.3V Power"),
    PinDefinition(18, "GPIO24", 24, "gpio", "GPIO"),
    PinDefinition(19, "GPIO10", 10, "spi", "SPI0 MOSI"),
    PinDefinition(20, "GND", None, "ground", "Ground"),
    PinDefinition(21, "GPIO9", 9, "spi", "SPI0 MISO"),
    PinDefinition(22, "GPIO25", 25, "gpio", "GPIO"),
    PinDefinition(23, "GPIO11", 11, "spi", "SPI0 SCLK"),
    PinDefinition(24, "GPIO8", 8, "spi", "SPI0 CE0"),
    PinDefinition(25, "GND", None, "ground", "Ground"),
    PinDefinition(26, "GPIO7", 7, "spi", "SPI0 CE1"),
    PinDefinition(27, "GPIO0", 0, "eeprom", "ID_SD / I2C0 SDA"),
    PinDefinition(28, "GPIO1", 1, "eeprom", "ID_SC / I2C0 SCL"),
    PinDefinition(29, "GPIO5", 5, "gpio", "GPCLK1"),
    PinDefinition(30, "GND", None, "ground", "Ground"),
    PinDefinition(31, "GPIO6", 6, "gpio", "GPCLK2"),
    PinDefinition(32, "GPIO12", 12, "gpio", "PWM0"),
    PinDefinition(33, "GPIO13", 13, "gpio", "PWM1"),
    PinDefinition(34, "GND", None, "ground", "Ground"),
    PinDefinition(35, "GPIO19", 19, "gpio", "PCM FS / SPI1 MISO"),
    PinDefinition(36, "GPIO16", 16, "gpio", "SPI1 CE2"),
    PinDefinition(37, "GPIO26", 26, "gpio", "GPIO"),
    PinDefinition(38, "GPIO20", 20, "gpio", "PCM DIN / SPI1 MOSI"),
    PinDefinition(39, "GND", None, "ground", "Ground"),
    PinDefinition(40, "GPIO21", 21, "gpio", "PCM DOUT / SPI1 SCLK"),
]

_PINCTRL_RE = re.compile(
    r"^\s*(\d+):\s+(\S+)\s+(?:(\S+)\s+)?\|\s+(hi|lo)\s+//\s+(.*?)\s*$"
)


def parse_pinctrl_output(raw: str) -> dict[int, dict[str, str]]:
    """Parse `pinctrl get` output keyed by BCM GPIO number."""
    states: dict[int, dict[str, str]] = {}
    for line in raw.splitlines():
        match = _PINCTRL_RE.match(line)
        if not match:
            continue
        bcm = int(match.group(1))
        mode = match.group(2)  # ip, op, a0..a8, no
        pull = match.group(3) or ""
        level = match.group(4)  # hi or lo
        desc = match.group(5)
        states[bcm] = {
            "mode": mode,
            "pull": pull,
            "level": level,
            "detail": desc,
        }
    return states
