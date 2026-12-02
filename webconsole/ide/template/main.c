/*
 * My first project – LED D1 (PN1) blinks.
 *
 * Ctrl+Shift+B builds the program and starts it in the simulator, in the experiment that is
 * selected in the web console ("Simple elements" has the LEDs D1-D4). F5 does the same and stops
 * at main() in the debugger.
 *
 * Register names come from the TI header tm4c1294ncpdt.h (hold Ctrl and click a name to open it).
 */
#include <stdint.h>
#include "tm4c1294ncpdt.h"

#define PIN1 (1u << 1)

static void delay(uint32_t loops)
{
    for (volatile uint32_t i = 0; i < loops; i++)
    {
    }
}

int main(void)
{
    SYSCTL_RCGCGPIO_R |= SYSCTL_RCGCGPIO_R12;          /* clock for port N */
    while ((SYSCTL_PRGPIO_R & SYSCTL_PRGPIO_R12) == 0) /* wait until port N is ready */
    {
    }
    GPIO_PORTN_DIR_R |= PIN1; /* PN1 = output */
    GPIO_PORTN_DEN_R |= PIN1; /* digital function on */

    for (;;)
    {
        GPIO_PORTN_DATA_R ^= PIN1; /* toggle LED D1 */
        delay(400000u);
    }
}
