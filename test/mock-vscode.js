'use strict';

/**
 * Mock of the `vscode` module sufficient to load and test `extension.ts`.
 */

const onCustomEventHandlers = [];

class DebugSession {
    constructor(type, id) {
        this.type = type;
        this.id = id;
        this.name = id;
    }
}

class EventEmitter {
    constructor() {
        this._listeners = [];
    }
    event(listener) {
        this._listeners.push(listener);
        return {dispose: () => {}};
    }
    fire(data) {
        this._listeners.forEach((l) => l(data));
    }
}

class DebugConsole {
    constructor() {
        this.lines = [];
    }
    appendLine(line) {
        this.lines.push(line);
    }
    clear() {
        this.lines = [];
    }
}

class DebugAdapterInlineImplementation {
    constructor(adapter) {
        this.adapter = adapter;
    }
}

class Terminal {
    constructor() {}
}

const vscode = {
    DebugSession,
    EventEmitter,
    DebugConsole,
    DebugAdapterInlineImplementation,
    Terminal,
    debug: {
        activeDebugConsole: new DebugConsole(),
        onDidReceiveDebugSessionCustomEvent(handler) {
            onCustomEventHandlers.push(handler);
            return {dispose: () => {}};
        },
        registerDebugAdapterDescriptorFactory() {
            return {dispose: () => {}};
        },
        registerDebugConfigurationProvider() {
            return {dispose: () => {}};
        },
        registerDebugAdapterTrackerFactory() {
            return {dispose: () => {}};
        },
    },
    window: {
        showErrorMessage() {},
        showWarningMessage() {},
        showInformationMessage() {},
    },
    workspace: {
        getConfiguration() {
            return {get: () => undefined};
        },
    },
    __onCustomEventHandlers: onCustomEventHandlers,
    __clearHandlers() {
        onCustomEventHandlers.length = 0;
    },
};

module.exports = vscode;
