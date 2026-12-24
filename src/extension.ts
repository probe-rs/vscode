/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/

'use strict';

import * as childProcess from 'child_process';
import {existsSync} from 'fs';
import * as os from 'os';
import * as vscode from 'vscode';
import {
    CancellationToken,
    DebugAdapterTracker,
    DebugAdapterTrackerFactory,
    DebugConfiguration,
    DebugConfigurationProvider,
    ProviderResult,
    WorkspaceFolder,
} from 'vscode';
import {probeRsInstalled} from './utils';
import {
    ProbeRsDebugAdapter,
    SourceFileMap,
    buildSourceFileMap,
    isRpcServer,
    resolveRemoteServerMode,
    uploadClientFiles,
} from './remoteServer';
import {DapTransport, StdioDapTransport, TcpDapTransport} from './transport';

export async function activate(context: vscode.ExtensionContext) {
    const descriptorFactory = new ProbeRSDebugAdapterServerDescriptorFactory();
    const configProvider = new ProbeRSConfigurationProvider();
    const trackerFactory = new ProbeRsDebugAdapterTrackerFactory();

    context.subscriptions.push(
        vscode.debug.registerDebugAdapterDescriptorFactory('probe-rs-debug', descriptorFactory),
        vscode.debug.registerDebugConfigurationProvider('probe-rs-debug', configProvider),
        vscode.debug.registerDebugAdapterTrackerFactory('probe-rs-debug', trackerFactory),
        vscode.debug.onDidReceiveDebugSessionCustomEvent(
            descriptorFactory.receivedCustomEvent.bind(descriptorFactory),
        ),
    );

    (async () => {
        if (!(await probeRsInstalled())) {
            const resp = await vscode.window.showInformationMessage(
                "probe-rs doesn't seem to be installed. Do you want to install it automatically now?",
                'Install',
            );

            if (resp === 'Install') {
                await installProbeRs();
            }
        }
    })();
}

export function deactivate(context: vscode.ExtensionContext) {
    return undefined;
}

// Cleanup inconsistent line breaks in String data
const formatText = (text: string) => `\r${text.split(/(\r?\n)/g).join('\r')}\r`;

// Constant for handling/filtering  console log messages.
const enum ConsoleLogSources {
    error = 'ERROR', // Identifies messages that contain error information.
    warn = `WARN`, // Identifies messages that contain warning information.
    info = 'INFO', // Identifies messages that contain summary level of debug information.
    debug = 'DEBUG', // Identifies messages that contain detailed level debug information.
    console = 'probe-rs-debug', // Identifies messages from the extension or debug adapter that must be sent to the Debug Console.
}

// This is just the default. It will be updated after the configuration has been resolved.
var consoleLogLevel = ConsoleLogSources.console;

// Common handler for error/exit codes
function handleExit(code: number | null, signal: string | null) {
    var actionHint: string =
        '\tPlease review all the error messages, including those in the "Debug Console" window.';
    if (code) {
        vscode.window.showErrorMessage(
            `${ConsoleLogSources.error}: ${ConsoleLogSources.console} exited with an unexpected code: ${code} ${actionHint}`,
        );
    } else if (signal) {
        vscode.window.showErrorMessage(
            `${ConsoleLogSources.error}: ${ConsoleLogSources.console} exited with signal: ${signal} ${actionHint}`,
        );
    }
}

// Adapted from https://stackoverflow.com/questions/2970525/converting-any-string-into-camel-case
function toCamelCase(str: string) {
    return str.replace(/(?:^\w|[A-Z]|\b\w|\s+)/g, function (match: string, index: number) {
        if (+match === 0) {
            return '';
        } // or if (/\s+/.test(match)) for white spaces
        return index === 0 ? match.toLowerCase() : match.toUpperCase();
    });
}

// Messages to be sent to the debug session's console.
// Any local (generated directly by this extension) messages MUST start with ConsoleLogLevels.error, or ConsoleLogSources.console, or `DEBUG`.
// Any messages that start with ConsoleLogLevels.error or ConsoleLogSources.console will always be logged.
// Any messages that come from the ConsoleLogSources.console STDERR will always be logged.
function logToConsole(consoleMessage: string, fromDebugger: boolean = false) {
    console.log(consoleMessage); // During VSCode extension development, this will also log to the local debug console
    if (fromDebugger) {
        // STDERR messages of the `error` variant. These deserve to be shown as an error message in the UI also.
        // This filter might capture more than expected, but since RUST_LOG messages can take many formats, it seems that this is the safest/most inclusive.
        if (consoleMessage.startsWith(ConsoleLogSources.error)) {
            vscode.debug.activeDebugConsole.appendLine(consoleMessage);
            vscode.window.showErrorMessage(consoleMessage);
        } else {
            // Any other messages that come directly from the debugger, are assumed to be relevant and should be logged to the console.
            vscode.debug.activeDebugConsole.appendLine(consoleMessage);
        }
    } else if (consoleMessage.startsWith(ConsoleLogSources.console)) {
        vscode.debug.activeDebugConsole.appendLine(consoleMessage);
    } else {
        switch (consoleLogLevel) {
            case ConsoleLogSources.debug: //  Log Info, Error AND Debug
                if (
                    consoleMessage.startsWith(ConsoleLogSources.console) ||
                    consoleMessage.startsWith(ConsoleLogSources.error) ||
                    consoleMessage.startsWith(ConsoleLogSources.debug)
                ) {
                    vscode.debug.activeDebugConsole.appendLine(consoleMessage);
                }
                break;
            default: // ONLY log console and error messages
                if (
                    consoleMessage.startsWith(ConsoleLogSources.console) ||
                    consoleMessage.startsWith(ConsoleLogSources.error)
                ) {
                    vscode.debug.activeDebugConsole.appendLine(consoleMessage);
                }
                break;
        }
    }
}

class ProbeRSDebugAdapterServerDescriptorFactory implements vscode.DebugAdapterDescriptorFactory {
    rttTerminals: [
        channelNumber: number,
        dataFormat: String,
        rttTerminal: vscode.Terminal,
        channelWriteEmitter: vscode.EventEmitter<string>,
    ][] = [];

    createRttTerminal(
        session: vscode.DebugSession | undefined,
        channelNumber: number,
        dataFormat: string,
        channelName: string,
    ) {
        // Make sure we have a terminal window per channel, for RTT Logging
        if (session) {
            let channelWriteEmitter = new vscode.EventEmitter<string>();
            let channelPty: vscode.Pseudoterminal = {
                onDidWrite: channelWriteEmitter.event,
                open: () => {
                    let windowIsOpen = true;
                    session
                        .customRequest('rttWindowOpened', {channelNumber, windowIsOpen})
                        .then((response) => {
                            logToConsole(
                                `${ConsoleLogSources.console}: RTT Window opened, and ready to receive RTT data on channel ${JSON.stringify(
                                    channelNumber,
                                    null,
                                    2,
                                )}`,
                            );
                        });
                },
                close: () => {
                    let session = vscode.debug.activeDebugSession;
                    if (!session) {
                        return;
                    }
                    let windowIsOpen = false;
                    session
                        .customRequest('rttWindowOpened', {channelNumber, windowIsOpen})
                        .then((response) => {
                            logToConsole(
                                `${ConsoleLogSources.console}: RTT Window closed, and can no longer receive RTT data on channel ${JSON.stringify(
                                    channelNumber,
                                    null,
                                    2,
                                )}`,
                            );
                        });
                },
            };
            let channelTerminalConfig: vscode.ExtensionTerminalOptions | undefined;
            let channelTerminal: vscode.Terminal | undefined;
            for (let reuseTerminal of vscode.window.terminals) {
                if (reuseTerminal.name === channelName) {
                    channelTerminal = reuseTerminal;
                    channelTerminalConfig =
                        channelTerminal.creationOptions as vscode.ExtensionTerminalOptions;
                    let windowIsOpen = true;
                    session
                        .customRequest('rttWindowOpened', {channelNumber, windowIsOpen})
                        .then((response) => {
                            logToConsole(
                                `${ConsoleLogSources.console}: RTT Window reused, and ready to receive RTT data on channel ${JSON.stringify(
                                    channelNumber,
                                    null,
                                    2,
                                )}`,
                            );
                        });
                    break;
                }
            }
            if (channelTerminal === undefined) {
                channelTerminalConfig = {
                    name: channelName,
                    pty: channelPty,
                };
                for (let index = 0; index < this.rttTerminals.length; index++) {
                    var [formerChannelNumber, , ,] = this.rttTerminals[index];
                    if (formerChannelNumber === channelNumber) {
                        this.rttTerminals.splice(+index, 1);
                        break;
                    }
                }
                channelTerminal = vscode.window.createTerminal(channelTerminalConfig);
                vscode.debug.activeDebugConsole.appendLine(
                    `${ConsoleLogSources.console}: Opened a new RTT Terminal window named: ${channelName}`,
                );
                this.rttTerminals.push([
                    +channelNumber,
                    dataFormat,
                    channelTerminal,
                    channelWriteEmitter,
                ]);
            }
            if (channelNumber === 0) {
                channelTerminal.show(false);
            }
        }
    }

    receivedCustomEvent(customEvent: vscode.DebugSessionCustomEvent) {
        // Only handle custom events that belong to this debugger. Custom events
        // from other debuggers are routed through the same VS Code event and
        // would otherwise be logged as unknown events to the Debug Console.
        if (customEvent.session.type !== 'probe-rs-debug') {
            return;
        }

        switch (customEvent.event) {
            case 'probe-rs-rtt-channel-config':
                this.createRttTerminal(
                    customEvent.session,
                    +customEvent.body?.channelNumber,
                    customEvent.body?.dataFormat,
                    customEvent.body?.channelName,
                );
                break;
            case 'probe-rs-rtt-data':
                let incomingChannelNumber: number = +customEvent.body?.channelNumber;
                for (var [channelNumber, dataFormat, , channelWriteEmitter] of this.rttTerminals) {
                    if (channelNumber === incomingChannelNumber) {
                        switch (dataFormat) {
                            case 'BinaryLE': //Don't mess with or filter this data
                                channelWriteEmitter.fire(customEvent.body?.data);
                                break;
                            default: //Replace newline characters with platform appropriate newline/carriage-return combinations
                                channelWriteEmitter.fire(formatText(customEvent.body?.data));
                        }
                        break;
                    }
                }
                break;
            case 'probe-rs-show-message':
                switch (customEvent.body?.severity) {
                    case 'information':
                        logToConsole(
                            `${ConsoleLogSources.info}: ${ConsoleLogSources.console}: ${JSON.stringify(customEvent.body?.message, null, 2)}`,
                            true,
                        );
                        vscode.window.showInformationMessage(customEvent.body?.message);
                        break;
                    case 'warning':
                        logToConsole(
                            `${ConsoleLogSources.warn}: ${ConsoleLogSources.console}: ${JSON.stringify(customEvent.body?.message, null, 2)}`,
                            true,
                        );
                        vscode.window.showWarningMessage(customEvent.body?.message);
                        break;
                    case 'error':
                        logToConsole(
                            `${ConsoleLogSources.error}: ${ConsoleLogSources.console}: ${JSON.stringify(customEvent.body?.message, null, 2)}`,
                            true,
                        );
                        vscode.window.showErrorMessage(customEvent.body?.message);
                        break;
                    default:
                        logToConsole(`${ConsoleLogSources.error}: ${ConsoleLogSources.console}: Received custom event with unknown message severity:
						${JSON.stringify(customEvent.body?.severity, null, 2)}`);
                }
                break;
            case `exited`:
                this.dispose();
                break;
            default:
                logToConsole(`${
                    ConsoleLogSources.error
                }: ${ConsoleLogSources.console}: Received unknown custom event:
				${JSON.stringify(customEvent, null, 2)}`);
                break;
        }
    }

    // Note. We do NOT use `DebugAdapterExecutable`, but always spawn the dap-server ourselves and
    // hand VSCode a `DebugAdapterInlineImplementation` wrapped around a [`DapTransport`].
    // - `DebugAdapterExecutable` would let VSCode own the stdio pipes, but it does not give us
    //   access to `stderr` [see ongoing issue in the VSCode repo](https://github.com/microsoft/vscode/issues/108145),
    //   and routing the debugger's `RUST_LOG` output to the user's Debug Console is a capability we
    //   want to keep. Owning the process ourselves also lets us apply client-side source-path
    //   rewrites in transit (see [`ProbeRsDebugAdapter`]).
    // - The transport underneath follows from the configuration: stdio for a server we launch
    //   ourselves, and TCP when the user points us at an existing (possibly remote) server
    //   with `server`.
    async createDebugAdapterDescriptor(
        session: vscode.DebugSession,
        executable: vscode.DebugAdapterExecutable | undefined,
    ): Promise<vscode.DebugAdapterDescriptor | null | undefined> {
        if (session.configuration.hasOwnProperty('consoleLogLevel')) {
            consoleLogLevel = session.configuration.consoleLogLevel.toLowerCase();
        }

        // Validate that the `cwd` folder exists.
        if (!existsSync(session.configuration.cwd)) {
            logToConsole(
                `${
                    ConsoleLogSources.error
                }: ${ConsoleLogSources.console}: The 'cwd' folder does not exist: ${JSON.stringify(
                    session.configuration.cwd,
                    null,
                    2,
                )}`,
            );
            vscode.window.showErrorMessage(
                `The 'cwd' folder does not exist: ${JSON.stringify(session.configuration.cwd, null, 2)}`,
            );
            return undefined;
        }

        // `server` names either an existing `probe-rs dap-server` to connect to over TCP
        // (`host:port`), or a remote probe-rs server whose probes we borrow over RPC
        // (any URL). Only the former is a server we do not launch ourselves.
        var existingServer: string | undefined =
            typeof session.configuration.server === 'string' &&
            session.configuration.server.length > 0 &&
            !isRpcServer(session.configuration.server)
                ? session.configuration.server
                : undefined;

        var transport: DapTransport = existingServer
            ? connectToExistingServer(existingServer)
            : await launchServerOverStdio(session, executable);

        // Always interpose our own [`ProbeRsDebugAdapter`] in front of the transport
        // so we can apply client-side source-path rewrites in transit.
        //
        // The rewrites come from two sources, combined into a single ordered
        // [`SourceFileMap`]:
        //   - The user's `sourceFileMap` setting in `launch.json` (language-agnostic;
        //     useful for C / cross-compile / docker-built artifacts where DWARF
        //     records build-host paths).
        //   - For Rust users, an auto-detected entry that maps the synthetic
        //     `/rustc/<hash>/...` build prefix to the active toolchain's local
        //     sysroot, so stepping into precompiled rustlib code resolves to a
        //     viewable file.
        // Either source may be empty; if both are empty the adapter is a verbatim
        // byte forwarder.
        var sourceFileMap: SourceFileMap;
        try {
            sourceFileMap = await buildSourceFileMap(
                session.configuration.sourceFileMap,
                (message) => logToConsole(`${ConsoleLogSources.console}: ${message}`),
            );
        } catch (error: any) {
            logToConsole(
                `${ConsoleLogSources.warn}: ${ConsoleLogSources.console}: Failed to build sourceFileMap: ${JSON.stringify(error?.message ?? error, null, 2)}`,
            );
            sourceFileMap = {entries: []};
        }

        return new vscode.DebugAdapterInlineImplementation(
            new ProbeRsDebugAdapter(transport, sourceFileMap),
        );
    }

    dispose() {
        // Attempting to write to the console here will loose messages, as the debug session has already been terminated.
        // Instead we use the `onWillEndSession` event of the `DebugAdapterTracker` to handle this.
    }
}

/**
 * Connect to a `probe-rs dap-server` that the user started and manages themselves.
 * Only TCP can reach such a server, because its stdio belongs to whoever launched it.
 */
function connectToExistingServer(server: string): DapTransport {
    var parts = new String(server).split(':', 2);
    var host = parts[0];
    var port = parts.length > 1 && parts[1].length > 0 ? +parts[1] : defaultServerPort;
    logToConsole(
        `${ConsoleLogSources.console}: Debug using existing server ${JSON.stringify(
            host,
        )} on port ${JSON.stringify(port)}`,
    );
    return new TcpDapTransport(host, port);
}

// Documented default for the `server` configuration property, used when the user gives a
// host without a port.
const defaultServerPort = 50000;

/**
 * Spawn a `probe-rs dap-server` process for this session and talk to it over its pipes.
 * This is how every session that the extension launches itself is served: no port is
 * allocated, and the server is not reachable from the network.
 * Omitting `--port` is what puts the dap-server in stdio mode.
 *
 * The probes are local unless `server` names a remote probe-rs server, in which case
 * `--host` points this process at it. Either way the process itself is local and reads
 * the configured files off this machine's disk.
 *
 * Rejects when the process cannot be spawned at all; a process that spawns but then
 * fails reports itself through [`superviseLaunchedServer`].
 */
async function launchServerOverStdio(
    session: vscode.DebugSession,
    executable: vscode.DebugAdapterExecutable | undefined,
): Promise<DapTransport> {
    var args: string[];
    if (session.configuration.hasOwnProperty('runtimeArgs')) {
        // Copy, so that repeated launches do not accumulate arguments on the configuration.
        args = [...session.configuration.runtimeArgs];
    } else {
        args = ['dap-server'];
    }
    args.push(...remoteProbeArgs(session.configuration));
    if (session.configuration.hasOwnProperty('logFile')) {
        args.push('--log-file');
        args.push(session.configuration.logFile);
    } else if (session.configuration.hasOwnProperty('logToFolder')) {
        args.push('--log-to-folder');
    }

    var options = {
        cwd: session.configuration.cwd,
        env: {...process.env, ...session.configuration.env},
        windowsHide: true,
    };

    // Force the debugger to generate
    options.env.CLICOLOR_FORCE = '1';

    var command = '';
    if (!executable) {
        if (session.configuration.hasOwnProperty('runtimeExecutable')) {
            command = session.configuration.runtimeExecutable;
        } else {
            command = debuggerExecutablePath();
        }
    } else {
        command = executable.command;
    }

    // The debug adapter process was launched by VSCode, and should terminate itself at the end of every debug session (when receiving `Disconnect` or `Terminate` Request from VSCode). The "false"(default) state of this option implies that the process was launched (and will be managed) by the user.
    args.push('--vscode');

    // Launch the debugger ...
    logToConsole(`${ConsoleLogSources.console}: Launching new server ${JSON.stringify(command)}`);
    logToConsole(
        `${ConsoleLogSources.debug.toLowerCase()}: Launch environment variables: ${JSON.stringify(withRedactedToken(args))} ${JSON.stringify(options)}`,
    );

    try {
        var launchedDebugAdapter = await startDebugServer(command, args, options);
    } catch (error: any) {
        logToConsole(`Failed to launch debug adapter: ${JSON.stringify(error)}`);

        var errorMessage = error;

        // Nicer error message when the executable could not be found.
        if ('code' in error && error.code === 'ENOENT') {
            errorMessage = `Executable '${command}' was not found.`;
        }

        return Promise.reject(`Failed to launch probe-rs debug adapter: ${errorMessage}`);
    }

    superviseLaunchedServer(launchedDebugAdapter);
    logToConsole(`${ConsoleLogSources.console}: Communicating with new server over stdio`);

    return new StdioDapTransport(launchedDebugAdapter);
}

/**
 * The arguments that point a locally launched dap-server at a remote probe-rs server,
 * derived from `server` and `token`. Empty for a session that drives local probes.
 *
 * The `server` value is passed through verbatim, so that schemes probe-rs gains later
 * work without a change here; it reports an unusable value on stderr.
 */
function remoteProbeArgs(config: vscode.DebugConfiguration): string[] {
    var host: string | undefined =
        typeof config.server === 'string' && isRpcServer(config.server)
            ? config.server.trim()
            : undefined;
    var token: string | undefined =
        typeof config.token === 'string' && config.token.length > 0 ? config.token : undefined;

    if (!host) {
        if (token) {
            logToConsole(
                `${ConsoleLogSources.warn}: ${ConsoleLogSources.console}: Ignoring 'token', because 'server' does not name a remote probe-rs server to authenticate against`,
            );
        }
        return [];
    }

    logToConsole(
        `${ConsoleLogSources.console}: Using probes from remote probe-rs server ${JSON.stringify(host)}`,
    );

    var args = ['--host', host];
    if (token) {
        args.push('--token', token);
    }
    return args;
}

/**
 * A copy of the launch arguments with the `--token` value replaced, for logging: the
 * Debug Console output routinely ends up in bug reports.
 */
function withRedactedToken(args: string[]): string[] {
    var index = args.indexOf('--token');
    if (index < 0 || index + 1 >= args.length) {
        return args;
    }
    var redacted = [...args];
    redacted[index + 1] = '<redacted>';
    return redacted;
}

/**
 * Route a launched dap-server's stderr to the Debug Console, and report its unexpected
 * exits. Nothing needs to be watched for on stdout: that is the DAP channel, owned by
 * [`StdioDapTransport`].
 */
function superviseLaunchedServer(server: childProcess.ChildProcessWithoutNullStreams) {
    var failed = false;

    // Capture stderr to ensure OS and RUST_LOG error messages can be brought to the user's attention.
    server.stderr?.on('data', (data: string) => {
        logToConsole(data.toString(), true);
    });
    server.on('close', (code: number | null, signal: string | null) => {
        if (!failed) {
            handleExit(code, signal);
        }
    });
    server.on('error', (err: Error) => {
        if (!failed) {
            failed = true;
            logToConsole(
                `${JSON.stringify(
                    ConsoleLogSources.error,
                )}: probe-rs dap-server process encountered an error: ${JSON.stringify(err)} `,
                true,
            );
            server.kill();
        }
    });
}

function startDebugServer(
    command: string,
    args: readonly string[],
    options: childProcess.SpawnOptionsWithoutStdio,
): Promise<childProcess.ChildProcessWithoutNullStreams> {
    var launchedDebugAdapter = childProcess.spawn(command, args, options);

    return new Promise<childProcess.ChildProcessWithoutNullStreams>((resolve, reject) => {
        function errorListener(error: any) {
            reject(error);
        }

        launchedDebugAdapter.on('spawn', () => {
            // The error listener here is only used for failed spawn,
            // so has to be removed afterwards.
            launchedDebugAdapter.removeListener('error', errorListener);

            resolve(launchedDebugAdapter);
        });
        launchedDebugAdapter.on('error', errorListener);
    });
}

/// Installs probe-rs if it is not present.
function installProbeRs() {
    let windows = process.platform === 'win32';
    let done = false;

    vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Window,
            cancellable: false,
            title: 'Installing probe-rs ...',
        },
        async (progress) => {
            progress.report({increment: 0});

            const launchedDebugAdapter = childProcess.exec(
                windows
                    ? `powershell.exe -encodedCommand ${Buffer.from(
                          'irm https://github.com/probe-rs/probe-rs/releases/latest/download/probe-rs-tools-installer.ps1 | iex',
                          'utf16le',
                      ).toString('base64')}`
                    : "curl --proto '=https' --tlsv1.2 -LsSf https://github.com/probe-rs/probe-rs/releases/latest/download/probe-rs-tools-installer.sh | sh",
                (error, stdout, stderr) => {
                    if (error) {
                        console.error(`exec error: ${error}`);
                        done = true;
                        return;
                    }
                    console.log(`stdout: ${stdout}`);
                    console.log(`stderr: ${stderr}`);
                },
            );

            const errorListener = (error: Error) => {
                vscode.window.showInformationMessage(
                    'Installation failed: ${err.message}. Check the logs for more info.',
                    'Ok',
                );
                console.error(error);
                done = true;
            };

            const exitListener = (code: number | null, signal: NodeJS.Signals | null) => {
                let message;
                if (code === 0) {
                    message = 'Installation successful.';
                } else if (signal) {
                    message = 'Installation aborted.';
                } else {
                    message =
                        'Installation failed. Go to https://probe.rs to check out the setup and troubleshooting instructions.';
                }
                console.error(message);
                vscode.window.showInformationMessage(message, 'Ok');
                done = true;
            };

            launchedDebugAdapter.on('error', errorListener);
            launchedDebugAdapter.on('exit', exitListener);

            const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            while (!done) {
                await delay(100);
            }

            launchedDebugAdapter.removeListener('error', errorListener);
            launchedDebugAdapter.removeListener('exit', exitListener);

            progress.report({increment: 100});
        },
    );
}

// Get the name of the debugger executable
//
// This takes the value from configuration, if set, or
// falls back to the default name.
function debuggerExecutablePath(): string {
    let configuration = vscode.workspace.getConfiguration('probe-rs-debugger');

    let configuredPath: string = configuration.get('debuggerExecutable') || defaultExecutable();

    return configuredPath;
}

function defaultExecutable(): string {
    switch (os.platform()) {
        case 'win32':
            return 'probe-rs.exe';
        default:
            return 'probe-rs';
    }
}

class ProbeRsDebugAdapterTrackerFactory implements DebugAdapterTrackerFactory {
    createDebugAdapterTracker(
        session: vscode.DebugSession,
    ): vscode.ProviderResult<vscode.DebugAdapterTracker> {
        const tracker = new ProbeRsDebugAdapterTracker();
        return tracker;
    }
}

class ProbeRSConfigurationProvider implements DebugConfigurationProvider {
    /**
     * Ensure the provided configuration has the essential defaults applied.
     */
    resolveDebugConfiguration(
        folder: WorkspaceFolder | undefined,
        config: DebugConfiguration,
        token?: CancellationToken,
    ): ProviderResult<DebugConfiguration> {
        // TODO: Once we can detect the chip, we can probably provide a working config from defauts.
        // if launch.json is missing or empty
        // if (!config.type && !config.request && !config.name) {
        // const editor = vscode.window.activeTextEditor;
        // if (editor && editor.document.languageId === 'rust') {
        //     config.type = 'probe-rs-debug';
        //     config.name = 'Launch';
        //     config.request = 'launch';
        //     ...
        // }
        // }

        // Assign the default `cwd` for the project.
        // TODO: We can update probe-rs dap-server to provide defaults that we can fill in here,
        // and ensure the extension defaults are consistent with those of the server.
        if (!config.cwd) {
            config.cwd = '${workspaceFolder}';
        }

        return config;
    }

    /**
     * Runs after VSCode has substituted variables (e.g. `${workspaceFolder}`) in
     * the configuration. We do two things here:
     *
     *   1) Resolve the effective `remoteServerMode` from the launch configuration.
     *      If the user set it explicitly we use that; otherwise we infer it from
     *      `server` (see `resolveRemoteServerMode`). The resolved boolean is
     *      written back onto the configuration so the dap-server sees a definite
     *      value.
     *   2) When `remoteServerMode` is in effect, read the three client-local
     *      files referenced in the configuration (`programBinary`, `svdFile`,
     *      `chipDescriptionPath`) and attach their base64-encoded contents to
     *      the configuration so the server can materialize them into its
     *      session-scoped temp directory.
     */
    async resolveDebugConfigurationWithSubstitutedVariables(
        folder: WorkspaceFolder | undefined,
        config: DebugConfiguration,
        token?: CancellationToken,
    ): Promise<DebugConfiguration | undefined> {
        config.remoteServerMode = resolveRemoteServerMode(config);
        if (config.remoteServerMode) {
            if (typeof config.server === 'string' && isRpcServer(config.server)) {
                logToConsole(
                    `${ConsoleLogSources.warn}: ${ConsoleLogSources.console}: 'remoteServerMode' is not needed when 'server' names a remote probe-rs server: the dap-server runs locally and reads your files directly`,
                );
            }
            logToConsole(
                `${ConsoleLogSources.console}: Running in remoteServerMode; uploading client-local files to ${
                    config.server ?? '(locally-managed dap-server)'
                }`,
            );
            try {
                await uploadClientFiles(config, (message) =>
                    logToConsole(`${ConsoleLogSources.console}: ${message}`),
                );
            } catch (error: any) {
                var message = `Could not upload local files to remote dap-server: ${
                    error?.message ?? error
                }`;
                logToConsole(
                    `${ConsoleLogSources.error}: ${ConsoleLogSources.console}: ${message}`,
                );
                vscode.window.showErrorMessage(message);
                // Returning `undefined` aborts the launch.
                return undefined;
            }
        }
        return config;
    }
}

class ProbeRsDebugAdapterTracker implements DebugAdapterTracker {
    onWillStopSession(): void {
        logToConsole(`${ConsoleLogSources.console}: Closing probe-rs debug session`);
    }

    // Code to help debugging the connection between the extension and the probe-rs debug adapter.
    // onWillReceiveMessage(message: any) {
    //     if (consoleLogLevel === toCamelCase(ConsoleLogSources.debug)) {
    //         logToConsole(`${ConsoleLogSources.debug}: Received message from debug adapter:
    // 		${JSON.stringify(message, null, 2)}`);
    //     }
    // }
    // onDidSendMessage(message: any) {
    //     if (consoleLogLevel === toCamelCase(ConsoleLogSources.debug)) {
    //         logToConsole(`${ConsoleLogSources.debug}: Sending message to debug adapter:
    // 		${JSON.stringify(message, null, 2)}`);
    //     }
    // }

    onError(error: Error) {
        if (consoleLogLevel === toCamelCase(ConsoleLogSources.debug)) {
            logToConsole(`${ConsoleLogSources.error}: Error in communication with debug adapter:
			${JSON.stringify(error, null, 2)}`);
        }
    }

    onExit(code: number, signal: string) {
        handleExit(code, signal);
    }
}
