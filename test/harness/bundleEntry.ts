/**
 * Bundle entry for the reload harness: the extension's real activate() plus the
 * fake vscode module's recorders, from ONE bundle — so the test and the code
 * under test share the same module instance (no duplicate stub copies).
 */
export { activate, deactivate } from '../../src/extension';
export { __harness } from './vscode';
