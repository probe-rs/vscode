'use strict';

const {strict: assert} = require('assert');

const {vscode, activate, context} = require('./bootstrap');

describe('receivedCustomEvent debugger guard', () => {
    beforeEach(() => {
        vscode.debug.activeDebugConsole.clear();
        vscode.__clearHandlers();
        activate(context);
    });

    it('handles probe-rs-debug custom events', () => {
        // Simulate a probe-rs-debug custom event being delivered.
        const event = {
            session: {type: 'probe-rs-debug', id: 'session-1'},
            event: 'probe-rs-show-message',
            body: {severity: 'information', message: 'hello'},
        };

        // Deliver the event directly to the registered handler.
        const handler = vscode.__onCustomEventHandlers[vscode.__onCustomEventHandlers.length - 1];
        handler(event);

        assert.strictEqual(
            vscode.debug.activeDebugConsole.lines.length,
            1,
            'expected one console line for probe-rs-debug event',
        );
        assert.match(vscode.debug.activeDebugConsole.lines[0], /hello/);
    });

    it('ignores custom events from other debuggers', () => {
        // Simulate a custom event delivered for a different debugger type.
        const event = {
            session: {type: 'some-other-debugger', id: 'session-2'},
            event: 'some-other-event',
            body: {config: {very: 'large', debug: 'configuration'}},
        };

        const handler = vscode.__onCustomEventHandlers[vscode.__onCustomEventHandlers.length - 1];
        handler(event);

        assert.strictEqual(
            vscode.debug.activeDebugConsole.lines.length,
            0,
            'expected no console lines for other debugger custom events',
        );
    });
});
