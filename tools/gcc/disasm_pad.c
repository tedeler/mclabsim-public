/*
 * Filler between the vector table and the program (gcc build only, placed by tools/gcc/link.ld).
 *
 * Why: the Disassembly view of the IDE (Cortex-Debug) asks GDB for C and assembler starting 200
 * instructions x 4 bytes = 800 bytes before the PC, and GDB takes the source file of the whole range
 * from its first address. Without this filler that address lies in the vector table in every small
 * program – no source there, so the view shows assembler only. With it, the range starts here, in code
 * with line information, and the C lines appear between the instructions.
 *
 * You only see this when you scroll up in the Disassembly view; it is never executed.
 */
__attribute__((naked, used, section(".text.r4mc_disasm_pad")))
void r4mc_disasm_pad(void)
{
    __asm volatile(".rept 416\n\tnop\n\t.endr"); /* 416 x 2 bytes = 832 bytes > 800 */
}
