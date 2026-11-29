// SPDX-FileCopyrightText: GSConnect Developers https://github.com/GSConnect
//
// SPDX-License-Identifier: GPL-2.0-or-later

import GLib from 'gi://GLib';


/**
 * A one-shot timer that fires after a period of uninterrupted idleness.
 *
 * Call idle() when nothing is happening and busy() when something is. The
 * callback runs once, after `seconds` seconds without a busy() in between.
 * Nothing is scheduled while the timer is not idle, so the cost of an unused
 * or busy timer is zero.
 */
export default class IdleTimer {

    /**
     * @param {number} seconds - How long to stay idle before `onIdle` runs
     * @param {Function} onIdle - Called once when the idle period is over
     */
    constructor(seconds, onIdle) {
        this._seconds = seconds;
        this._onIdle = onIdle;
        this._id = 0;
    }

    get running() {
        return this._id > 0;
    }

    /**
     * Nothing is happening: start counting, unless already counting.
     */
    idle() {
        if (this._id > 0)
            return;

        this._id = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            this._seconds,
            () => {
                this._id = 0;
                this._onIdle();

                return GLib.SOURCE_REMOVE;
            }
        );
    }

    /**
     * Something is happening: forget the time that has passed.
     */
    busy() {
        this.stop();
    }

    /**
     * Cancel the timer.
     */
    stop() {
        if (this._id > 0) {
            GLib.source_remove(this._id);
            this._id = 0;
        }
    }
}
