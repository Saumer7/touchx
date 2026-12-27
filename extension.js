import Clutter from 'gi://Clutter';
import St from 'gi://St';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Ripples from 'resource:///org/gnome/shell/ui/ripples.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

const OsdWindowManager = Main.osdWindowManager;

// Modded behaviour: a small dot (DOT_SCALE) follows the finger while sliding
// or tapping.  On release the dot plays the original TouchX three-ring burst;
// upstream played that animation at touch-begin, the follow needed the small
// state instead.
const DOT_SCALE = 0.35;   // size of the dot that follows the finger
// Total travel that turns a release into a fade of the dot itself instead of the
// three-ring burst.  Counted as the sum of every step, not start-to-end, so a
// finger that wanders and comes back still counts as a slide.
const SCROLL_FADE_PX = 24;
// Length of that fade in `settings.time` units.  Shorter than the burst and
// front-loaded (see _fadeDot), so the dot is gone before the next touch lands.
const FADE_MS = 40;
const TOUCH_EVENT_NAMES = {0: 'BEGIN', 1: 'UPDATE', 2: 'END', 3: 'CANCEL'};
// Safety net: if a touch's TOUCH_END never arrives (long-press menus,
// browser touch grabs, ...), force-hide its dot after this many ms
// of inactivity.
const WATCHDOG_MS = 500;
// A touch held this long without moving is treated as a long-press (menu
// grab): its dot gets one extra WATCHDOG_MS window before being hidden,
// because the shell may swallow its TOUCH_END until the menu closes.  The
// release burst itself is the same for every kind of touch.
const LONG_PRESS_MS = 600;
// Length of the release burst in units of `settings.time`: ring 1 runs
// 0 + 60, ring 2 2 + 70, ring 3 3 + 80, so ring 3 is the last to finish at
// 83.  With time=8 that is 664 ms.  While any ring is still animating the dot
// must not be handed to a new touch (`_showDot` kills ring 1's transitions) and
// must not be swept (`_clearStaleDots` hides an unowned ring 1 mid-fade).
const BURST_MS = 83;
// Release default: quiet.  The per-event trace costs thousands of journal
// lines per session; set true (and re-login) to get it back:
//   journalctl --user -g 'TouchX' -b
const DEBUG_LOG = false;
// Persisted raw->stage calibration so a new login does not have to
// relearn from two touches. Delete the file to force relearning.
// v4: every sample carries a fingerprint of the monitor layout, because
// the same raw panel coordinate maps to different stage coordinates
// when the arrangement or scaling changes (that mixing produced the
// "dot lags the finger further left the more right you touch" error).
const CALFILE = GLib.get_user_data_dir() + '/touchxslide-cal.json';

// How fresh a kernel position has to be to still "own" the touch it moved
// (see _onKernelPosition/_updateRipplePosition).  GLib monotonic time is in
// microseconds, so every comparison below multiplies by 1000.
const KERNEL_FRESH_MS = 120;
// How long a deferred multi-finger release waits for evidence (a kernel
// move proves the dot's finger is still down) before it must decide.
const LIFT_RESOLVE_MS = 300;
// This panel re-registers a contact it never lifted: `ABS_MT_TRACKING_ID=-1`
// for a slot, then a *new* tracking id on that same slot within ~1 s
// (measured on this panel: hundreds of such transitions, median gap about 300 ms).  Clutter
// follows with a TOUCH_BEGIN for the new id and never sends a TOUCH_END for the
// old one, so the release that looked real was not a release: the finger stayed
// down and kept sliding.  The ring painted for it fades where a finger still
// is - the cursor read as a tap while sliding - and the real release
// then only fires when the whole glass empties, seconds late.
const RECHURN_MS = 700;
// How far a re-registered contact has to be for its release ring to be judged a
// genuine re-tap instead of a churn (see _resolveChurn).  Inside a modal grab the
// stage never closes the id, so distance is the only evidence left, and this is
// where it splits on this panel: measured cycles were 0-60 px
// for 18 of them (same finger, reported again) and >=190 px for the other 8 (new
// tap elsewhere), with nothing between 60 and 80 px.
const CHURN_MOVE_PX = 60;
// How long a dot may survive while nothing moves it.  The kernel counts
// fingers, not dots, and this panel emits ABS_MT_SLOT only while contacts
// overlap, so in a grabbed view (app drawer) a kernel release cannot name the
// dot it closed.  Those leftovers used to sit in `_kernelDot`'s candidate set
// for ~6.5 s and steal the sliding finger's coordinates (measured:
// `kernel release deferred slot=0 others=11`, `evroute … routes=960 idmiss=71`):
// the live dot froze and the ghost burst where it was last seen.  Note that a
// resting finger does *not* keep its dot fed - the panel reports X/Y only when
// the contact moves (a slot can stay live for seconds without a report) - so
// this bound applies to a dot whose slot the kernel no longer reports.
const DOT_IDLE_MS = 2000;
// How long a dot the kernel *still names* is held without movement.  This is
// not the same question as above: the kernel says the contact is on the glass,
// so nothing here proves it lifted and the dot must stay until the tracking-id
// event arrives, however long the finger rests.  Bounded only so that a
// tracking-id event the reader never saw cannot park a cursor forever.
const HOLD_MAX_MS = 10000;
// Verbose logs are cheap but not free: sample them.
const LOG_EVERY = 32;
const CAL_PROGRESS_STEP = 8;
// How often the calibration feed says it is still learning (see _calFeedNote):
// one line per this many samples of a node, so a long slide cannot bury it.
const CAL_FEED_STEP = 8;

// Calibration sample budget.
const CAL_MAX = 240;           // total samples kept (newest win)
const CAL_PER_NODE = 40;       // per node and per layout
const CAL_STALE_KEEP = 40;     // per node, for layouts no longer active
const CAL_SAVE_MS = 5000;      // coalesce calibration writes
const RESCAN_MS = 15000;       // node re-scan and re-fit period
const READ_RETRY_MS = 250;     // backoff after a short/empty read
// A sample is skipped when the stage point and the raw point are both closer
// to the previous sample than these - nothing new was learned.
const CAL_FEED_MIN_PX = 80;    // stage pixels
const CAL_FEED_SKIP_RAW = 1200; // raw panel units
// ... and only accepted while the raw point has not drifted further than this.
const CAL_FEED_MAX_RAW = 700;
// Stage px; once a map is learned, samples that disagree with it by more
// than this are era artifacts and are not fed into the fit any more.  The
// wide 450px bound only caught the other-panel era, but a second poison
// shape went unnoticed under it: with two fingers down the panel reports
// one coordinate stream, so stage-B got paired with raw-A and the swap
// landed 40-250px off the line - every such sample dragged the slope a
// little and the map eroded (0.0622 -> 0.0585 -> 0.0317 in one test
// session).  Clean single-contact data sits inside 40px, so the gate goes
// there; the map itself is protected by the trust lock in _evCalFit.
const CAL_MAP_TOL_PX = 40;

// Fitting and activation thresholds (see _evCalFit).  Two-point fits and
// absolute spreads both produced wrong maps in practice: the slope window and
// the residual test below are what keep a wrong map from driving the dot.
const FIT_MIN_N = 6;
const FIT_MIN_SPREAD = 300;      // px per axis; below this nothing identifies a slope
const FIT_NARROW_SPREAD = 1000;  // px; narrower needs to be near-exact...
const FIT_NARROW_MAX_ERR = 60;   // ... that is, this max residual in px
const FIT_REJECT_PX = 250;       // outlier threshold
const FIT_REJECT_FACTOR = 4;     // bad * FACTOR > n  =>  more than 25% outliers
const FIT_SLOPE_MIN = 0.03;
const FIT_SLOPE_MAX = 0.2;
// A fit whose worst residual stays inside this is exact enough to *be* the
// panel map: months of clean use never leave worse, while a mixed pair
// cannot hide under it (the erosion this guards: 0.0622 -> 0.0317 in one
// session).  Once such a map is live, a later refit can only replace it by
// claiming the same exactness, so a handful of bad pairs can no longer drag
// the slope down a little at a time.
const FIT_TRUST_PX = 40;

// input_event record size on a 64-bit kernel.
const EV_RECORD_BYTES = 24;



export default class TouchXExtension extends Extension {
    constructor(metadata){
        super(metadata);
        this._settings = null;
        this._touchId = null;
        this._rtime = 10;
        this._seat = null;
        this._restoreTouchMode = null;
        this._oskBtn = null;
        this._icon = null;
        this._oskEnabledIcon = null;
        this._oskDisabledIcon = null;
        this._rippList = null;
        this._active = new Map();
        this._touchInfo = new Map();
        this._watchOk = false;
        this._watchStreams = [];
    }

    _onOskBtnClicked(event){

        if (event.type() == Clutter.EventType.TOUCH_END ||
             (event.type() == Clutter.EventType.BUTTON_RELEASE && !event.is_pointer_emulated())){

                if (this._seat.get_touch_mode()) {
                this._seat.get_touch_mode = () => false;
                Main.keyboard._syncEnabled();

                this._icon.set_gicon(this._oskDisabledIcon);
                this._settings.set_boolean('lastoskon', false);
                if (OsdWindowManager.showAll)
                    OsdWindowManager.showAll(this._oskDisabledIcon, "OSK Disabled");
                else
                    OsdWindowManager.show(-1, this._oskDisabledIcon, "OSK Disabled");
                // console.log('Touch mode disabled');
            }
            else
            {
                this._seat.get_touch_mode = () => true;
                Main.keyboard._syncEnabled();

                this._icon.set_gicon(this._oskEnabledIcon);
                this._settings.set_boolean('lastoskon', true);
                if (OsdWindowManager.showAll)
                    OsdWindowManager.showAll(this._oskEnabledIcon, "OSK Enabled");
                else
                    OsdWindowManager.show(-1, this._oskEnabledIcon, "OSK Enabled");
                // console.log('Touch mode enabled');
            }

        }

        return Clutter.EVENT_PROPAGATE;

    }

    _createPanelOSK(){

        this._seat = Clutter.get_default_backend().get_default_seat();
        this._restoreTouchMode = this._seat.get_touch_mode;

        this._oskBtn = new PanelMenu.Button(0.0, 'touchModeBtn@touchxslide', true);

        let oskEnabledPath = this.path + "/media/osk-enabled-symbolic.svg";
        let oskDisabledPath = this.path + "/media/osk-disabled-symbolic.svg";
        this._oskEnabledIcon = Gio.FileIcon.new(Gio.File.new_for_path(oskEnabledPath));
        this._oskDisabledIcon = Gio.FileIcon.new(Gio.File.new_for_path(oskDisabledPath));
        let gicon;
        // read key 'lastoskon' from settings to set initial mode
        if (this._settings.get_boolean('lastoskon')){
            this._seat.get_touch_mode = () => true;
            gicon = this._oskEnabledIcon;
        }
        else{
            this._seat.get_touch_mode = () => false;
            gicon = this._oskDisabledIcon;
        }

        this._icon = new St.Icon({gicon: gicon, style_class : 'system-status-icon'});

        this._oskBtn.add_child(this._icon);
        Main.panel.addToStatusArea('touchModeBtn@touchxslide', this._oskBtn);
        this.oskBtnId = this._oskBtn.connect('captured-event', (actor, event) => this._onOskBtnClicked(event));

    }

    _removePanelOSK(){

        if (this.oskBtnId){
            this._oskBtn.disconnect(this.oskBtnId);
            this.oskBtnId = null;
        }

        if (this._oskBtn){
            this._oskBtn.destroy();
            this._oskBtn = null;
        }

        if (this._restoreTouchMode){
            this._seat.get_touch_mode = this._restoreTouchMode;
            this._restoreTouchMode = null;
        }

        this._seat = null;
        this._icon = null;
        this._oskEnabledIcon = null;
        this._oskDisabledIcon = null;

    }

    _setOsk() {
        const oskBtnOn = this._settings.get_boolean('oskbtn');
        // On oskBtnOn: create panel button. On oskBtnOff: remove panel button.
        if (oskBtnOn){
            if (!this._oskBtn){
                this._createPanelOSK();
            }
        }
        else{
            if (this._oskBtn){
                this._removePanelOSK();
            }
        }
    }

    _playAnimation(mode, widget, x, y, reanimate = true) {

        // Kernel and stream callbacks are asynchronous, so a ripple can be
        // gone by the time they run; dropping the frame is right, throwing
        // only prints an error from inside the callback.
        if (!widget || widget._stage === undefined)
            return;

        if (mode == 'touch') {
            const ripples = widget;
            const fromX = ripples._x;
            const fromY = ripples._y;
            ripples._x = x;
            ripples._y = y;
            // Evidence for the deferred kernel release: whoever moved this
            // dot last (kernel or stage) proves the finger is still down.
            ripples._lastMoveAt = GLib.get_monotonic_time();

            ripples._stage.set_child_above_sibling(ripples._ripple1, null);
            ripples._stage.set_child_above_sibling(ripples._ripple2, ripples._ripple1);
            ripples._stage.set_child_above_sibling(ripples._ripple3, ripples._ripple2);

            if (reanimate) {
                // A fresh touch starts the slide budget from zero.
                ripples._moveDist = 0;
                this._showDot(ripples, x, y);
            } else {
                ripples._moveDist = (ripples._moveDist ?? 0) +
                    Math.hypot(x - fromX, y - fromY);
                this._moveDot(ripples, x, y);
            }
        }

    }

    // Place the small dot at (x, y), centred on the touch point, no growth.
    _showDot(ripples, x, y) {
        const r = ripples._ripple1;
        r.remove_all_transitions();
        // This dot is a cursor again, not a burst that is still fading.
        ripples._burstUntil = null;
        ripples._releasedSlot = null;
        r.x = x;
        r.y = y;
        r.set_translation(-ripples._px * r.width, -ripples._py * r.height, 0.0);
        r.opacity = 255;
        r.scale_x = r.scale_y = DOT_SCALE;
        r.visible = true;
    }

    // Move the small dot while the finger slides.
    _moveDot(ripples, x, y) {
        const r = ripples._ripple1;
        r.x = x;
        r.y = y;
        r.set_translation(-ripples._px * r.width, -ripples._py * r.height, 0.0);
    }

    // On release: the original TouchX ripple burst — three concentric
    // rings growing outwards while fading out.
    _playReleaseAnimation(ripples) {
        const rtime = this._rtime;
        // Remember how long this dot is still a burst rather than a cursor.
        // `_show` takes it as soon as the rings are done; taking it earlier
        // cuts the fade (`_showDot` resets ring 1).
        ripples._burstUntil = GLib.get_monotonic_time() + BURST_MS * rtime * 1000;
        ripples._lastReleaseAt = GLib.get_monotonic_time();
        ripples._animRipple(ripples._ripple1, 0,        60 * rtime,  0.2, 1.0, 1.15);
        ripples._animRipple(ripples._ripple2, 2 * rtime, 70 * rtime, 0.0, 0.7, 1.125);
        ripples._animRipple(ripples._ripple3, 3 * rtime, 80 * rtime, 0.0, 0.3, 1.0);
    }

    // Release a slid dot where it stands: the small ring fades in place instead
    // of growing into the three-ring burst.  The dot never changes size and
    // rings 2 and 3 stay put; the fade is shorter than the burst and
    // front-loaded, so the dot is gone before the next touch lands.
    _fadeDot(ripples) {
        const r = ripples._ripple1;
        r.remove_all_transitions();
        ripples._burstUntil = GLib.get_monotonic_time() + FADE_MS * this._rtime * 1000;
        ripples._lastReleaseAt = GLib.get_monotonic_time();
        r.opacity = 255;
        r.ease({
            opacity: 0,
            duration: FADE_MS * this._rtime,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    // `fromKernel` marks a dot this extension opened from kernel coordinates
    // rather than a stage TOUCH_BEGIN (see _onKernelPosition).  The calibration
    // pairing at the bottom of this method must be skipped for such a dot: its
    // x,y are the fit's own output, so pairing them with the raw point they came
    // from is a tautology that would re-confirm whatever the map currently says.
    _show(mode, x, y, touchId, fromKernel = false, kernelNode = null) {

        if (!this._rippList)
            return;

        if (mode == 'touch') {
            // An id-less touch must not own a dot: an unowned dot is handed
            // coordinates by the kernel route and bursts under whichever
            // finger moves next (see _setRipple).
            if (touchId === null || touchId === undefined) {
                this._note(`TouchX: touch begin without an id at ${x},${y}`);
                return;
            }

            this._clearStaleDots();

            // The dot that owns this id and was churned moments ago is the
            // same finger continuing, not a new touch.  Pushing it aside hides
            // all three actors and re-shows them once per cycle (~230 ms on
            // this panel), which is the visible flicker: the cursor vanishes and
            // reappears while the finger never left the glass.  Keep the dot and
            // re-place ring 1 on it instead.
            const now = GLib.get_monotonic_time();
            let continuing = null, kept = '';
            for (const ripples of this._rippList) {
                if (ripples._touchId !== touchId)
                    continue;
                if (ripples._churnAt &&
                    now - ripples._churnAt <= RECHURN_MS * 1000) {
                    continuing = ripples;
                    kept = 'kept (re-registered)';
                    break;
                }
                // A dot the kernel opened is the same case by a different
                // evidence: while the kernel still names this slot, a BEGIN that
                // carries this id is the finger still on the glass, not a new
                // touch reusing the slot number.  Pushing it aside would hide and
                // re-show the actors one more time at the moment the stage finally
                // stops being silent.
                if (ripples._kernelOnly && this._liveSlotHas(touchId)) {
                    continuing = ripples;
                    kept = 'kept (kernel-originated)';
                    break;
                }
            }
            if (continuing) {
                continuing._churnAt = null;
                // From here the stage drives this dot, so the kernel-origin flag
                // must not keep protecting it against a genuinely new touch.
                continuing._kernelOnly = null;
                continuing._kernelNode = null;
            }

            // Slot ids get reused: force-hide any dot still holding this id
            // so two ripples never share one touchId.  This goes through
            // _releaseRipple rather than clearing the id by hand, so the dot's
            // watchdog and touch state go with it - and above all a lift
            // decision that is still pending for it: that timer fires up to
            // LIFT_RESOLVE_MS after a release, and against a dot that now
            // belongs to a finger on the glass it bursts that finger's cursor.
            for (let i = 0; i < this._rippList.length; i++) {
                const ripples = this._rippList[i];
                if (ripples._touchId !== touchId || ripples === continuing)
                    continue;
                // Which dot this new touch pushes aside, and whether it was
                // still waiting on a lift decision.  Without this the journal
                // shows a dot vanishing with no release line at all, so
                // "two ripples for one id" cannot be traced back to the hand-
                // over that resolved it.
                this._dbg(`TouchX: reuse slot=${touchId} dropped dot=${i} ` +
                    `pending=${this._liftResolve?.has(ripples) ? 'yes' : 'no'}`);
                this._releaseRipple(ripples, false);
            }

            // A free dot whose burst is still animating is not free: handing it
            // to a new finger re-shows ring 1 at the new position while rings 2
            // and 3 keep fading where the released finger was, and the fade dies
            // mid-flight.  Prefer a dot whose burst is over; only when every
            // unowned dot is bursting take one, the one closest to finishing.
            let picked = -1, soonest = 0;
            for (let i = 0; i < this._rippList.length; i++) {
                const ripples = this._rippList[i];
                if (ripples._touchId)
                    continue;
                const until = ripples._burstUntil ?? 0;
                if (until <= now) {
                    picked = i;
                    break;
                }
                if (picked < 0 || until < soonest) {
                    picked = i;
                    soonest = until;
                }
            }
            // The continuing dot wins over the search: it is the finger this
            // id belongs to, not a spare.
            const pick = continuing ? this._rippList.indexOf(continuing) : picked;
            if (pick >= 0) {
                const ripples = this._rippList[pick];
                ripples._touchId = touchId;
                // B42-a: who opened this dot.  A kernel-originated dot keeps the
                // mark until the stage claims the same contact (see the
                // `kept (kernel-originated)` branch above), so a BEGIN that lands
                // while the kernel still names the slot cannot take it away.
                ripples._kernelOnly = fromKernel;
                // Which node opened this dot.  `slot` numbers are per node, so a
                // later stage close has to be able to tell whose contact this slot
                // still names (see _hideRipple).
                ripples._kernelNode = fromKernel ? kernelNode : null;
                // The burst we did not wait out, if any: this is the only line
                // that says a fade was cut, so it has to be visible in the log.
                // Measured against the dot we actually took, not against the
                // candidate the search last looked at.
                const cut = Math.max(0,
                    Math.round(((ripples._burstUntil ?? 0) - now) / 1000));
                this._dbg(`TouchX: show slot=${touchId} ripple=${pick} ${x},${y}` +
                    (continuing ? ` ${kept}` : '') +
                    (fromKernel ? ' (kernel-only)' : '') +
                    (cut ? ` burst-cut left=${cut}ms` : ''));
                this._playAnimation(mode, ripples, x, y, true);
                // Ground truth for the map comes from the stage.  A kernel-only
                // dot's coordinates were derived from raw through the fit, so
                // neither _lastShow nor a cal sample may be set from it: the late
                // pairing in _onKernelPosition would feed the fit its own output.
                if (!fromKernel)
                    this._lastShow = { x, y, t: GLib.get_monotonic_time() };
                this._touchInfo.set(touchId, {
                    t0: GLib.get_monotonic_time(), x0: x, y0: y, moved: false,
                });
                this._armWatchdog(touchId);
                if (fromKernel)
                    return;
                // Calibration: pair stage coords with the kernel's raw
                // position so we can later map raw -> stage.
                // Freshest, not yet used, and inside the pairing window: an
                // already paired position could otherwise be sampled against
                // several different stage points.  One scan, like `_calFeed`:
                // copying and sorting every contact's position per BEGIN bought
                // nothing, because only the newest one is ever used.
                let kp = null;
                for (const q of this._kernelPos?.values() ?? [])
                    if (!q.paired && q.x !== undefined && q.y !== undefined &&
                        q.t !== undefined && now - q.t < KERNEL_FRESH_MS * 1000 &&
                        (!kp || q.t > kp.t))
                        kp = q;
                if (kp && this._calAgree(kp.node, x, y, kp.x, kp.y) &&
                    (this._calPts ?? []).filter(q =>
                    q.node === kp.node &&
                    q.sig === this._layoutSig()).length < CAL_PER_NODE) {
                    kp.paired = true;
                    this._calPts.push({
                        node: kp.node, x, y, rx: kp.x, ry: kp.y,
                        sig: this._layoutSig(),
                    });
                    this._dbg(`TouchX: cal node=${kp.node} stage=${x},${y} raw=${kp.x},${kp.y}`);
                    this._evCalFit(kp.node);
                    this._persistCalSoon();
                    this._calProgress(kp.node);
                }
                return;
            }
            this._note(`TouchX: no free ripple for touch ${touchId}`);
        }
    }

    _updateRipplePosition(x, y, touchId) {

        if (!this._rippList)
            return;

        // Ground truth: every stage update is a calibration sample
        // (this bootstraps calibration during normal use).
        if (this._watchOk)
            this._calFeed(x, y);

        // The kernel owns a touch only while it actually moved it
        // (same touch within 120 ms); otherwise the stage drives.
        const lk = this._lastKernelMove;
        if (this._watchOk && lk && lk.id === touchId &&
            GLib.get_monotonic_time() - lk.t < KERNEL_FRESH_MS * 1000)
            return;

        for (const ripples of this._rippList) {
            if (ripples._touchId === touchId) {
                this._dbg(`TouchX: update slot=${touchId} ${x},${y}`);
                this._playAnimation('touch', ripples, x, y , false);
                const info = this._touchInfo.get(touchId);
                if (info && !info.moved &&
                    (Math.abs(x - info.x0) > 10 || Math.abs(y - info.y0) > 10))
                    info.moved = true;
                this._armWatchdog(touchId); // reset the inactivity timer
                return;
            }
        }
        this._dbg(`TouchX: update missed slot=${touchId}`);
    }

    // Give a ripple up: stop its watchdog, drop its touch state and play the
    // release burst.  Both the stage END path and the kernel release path go
    // through here so neither can leave a timer or a stale entry behind.
    _releaseRipple(ripples, burst = true) {
        this._lastShow = null;
        // A finger that slid far enough leaves its dot behind as a fade instead
        // of a burst; the total travel is what counts, not start-to-end.
        const scrolled = (ripples._moveDist ?? 0) >= SCROLL_FADE_PX;
        // The dot is gone: a lift decision still pending for it must not fire
        // against a ripple that may have been handed to another contact.
        const pending = this._liftResolve?.get(ripples);
        if (pending !== undefined) {
            GLib.source_remove(pending);
            this._liftResolve.delete(ripples);
        }
        const slot = ripples._touchId;
        this._disarmWatchdog(slot);
        this._touchInfo.delete(slot);
        ripples._touchId = null;
        ripples._liftDeferredAt = null;
        ripples._liftResolveUntil = null;
        ripples._churnAt = null;
        ripples._kernelNode = null;
        // Which kind of dot this burst belongs to: a kernel-originated one lives in
        // a view whose stage will never send a close for it, so a churn against it
        // has to be judged by distance (see _deferChurn / _resolveChurn).  Read
        // before the mark itself is cleared, and paired with `_releasedSlot`, which
        // only exists for a burst.
        ripples._releasedKernel = ripples._kernelOnly === true;
        ripples._kernelOnly = null;
        // Which contact this ring belongs to: if the kernel re-registers that
        // slot before the fade finishes, the finger never left and the ring was
        // painted by a churn (see _churnRelease).
        ripples._releasedSlot = burst && !scrolled ? slot : null;
        if (burst && scrolled) {
            this._fadeDot(ripples);
            return;
        }
        if (burst) {
            this._playReleaseAnimation(ripples);
            return;
        }
        // Not a lift: nobody has driven this dot for DOT_IDLE_MS while the
        // kernel still reports fingers, so its contact was closed without being
        // named and the finger is somewhere else.  Bursting it paints the
        // release ring at a position no finger ever touched, seconds after the
        // fact - hide the actors and leave the burst to real releases.
        for (const r of [ripples._ripple1, ripples._ripple2, ripples._ripple3]) {
            r.remove_all_transitions();
            r.visible = false;
        }
    }

    _hideRipple(touchId, burst = true) {

        if (!this._rippList)
            return;

        // A hide without an id cannot name a dot.  It used to reach here as
        // `undefined`, from the watchdog of a pooled dot that never had an id,
        // and matched that dot; those keys are gone now (see _setRipple), so
        // this only says loudly if a caller ever forgets the id again.
        if (touchId === null || touchId === undefined) {
            this._note('TouchX: hide without a touch id');
            return;
        }

        for (const ripples of this._rippList) {
            if (ripples._touchId === touchId) {
                // A dot the kernel opened can be closed here by a TOUCH_END that
                // belongs to a *different* contact: slot numbers are reused, and this
                // panel lifts contacts Clutter never opened a dot for.  If the kernel
                // still names that contact, the finger is on the glass and bursting
                // the dot removes the cursor underneath it (every hide found the
                // the slot still live).  The node is part of the question - two nodes
                // for one controller share slot numbers (see _churnRelease).
                if (ripples._kernelOnly) {
                    const down = ripples._kernelNode
                        ? (this._liveSlots?.has(
                            this._slotKey(ripples._kernelNode, touchId)) ?? false)
                        : this._liveSlotHas(touchId);
                    this._dbg(`TouchX: hide slot=${touchId} on a kernel-driven ` +
                        `dot=${this._rippList.indexOf(ripples)} ` +
                        `node=${ripples._kernelNode ?? '?'} slot live=${down ? 'yes' : 'no'}`);
                    if (down) {
                        this._dbg(`TouchX: hide slot=${touchId} ignored, slot live=yes ` +
                            `(the kernel still names this contact - it goes on its own ` +
                            `tracking-id event, or the watchdog's hold)`);
                        return;
                    }
                }
                this._dbg(`TouchX: hide slot=${touchId}${burst ? '' : ' (silent)'}`);
                this._releaseRipple(ripples, burst);
                // Marks "the stage just closed a contact": a kernel release
                // right after this is ambiguous, see _onKernelRelease.  A
                // silent hide is not a stage close - it is a leftover the
                // watchdog cleaned up, and must not make the next release look
                // ambiguous.
                if (burst) {
                    this._lastClutterClose = {
                        t: GLib.get_monotonic_time(), touchId,
                    };
                }
                return;
            }
        }
        // TOUCH_END for an already-hidden touch: ignore instead of throwing.
        this._lastShow = null;
        this._disarmWatchdog(touchId);
        this._touchInfo.delete(touchId);
    }

    // Record that the stage closed this id.  Called from the captured-event
    // handler for every TOUCH_END/TOUCH_CANCEL, whether or not a dot still
    // owns the id: the kernel-first release path gives the dot up before
    // Clutter's TOUCH_END arrives, so `_lastClutterClose` - written only by a
    // `_hideRipple` that found a dot - never sees that close.  The churn guard
    // needs the close itself, not the dot that happened to hold it (see
    // _churnRelease).  Per id, not just the last close: two fingers closing in
    // the same report must each be remembered, and the id is the question
    // `_churnRelease` asks.
    _noteStageClose(touchId) {
        const closed = this._stageClosed;
        closed.set(String(touchId), GLib.get_monotonic_time());
    }

    // Journal log of every touch event.  The flag is checked here, so
    // no call site can produce output while DEBUG_LOG is false.
    _dbg(msg) {
        if (DEBUG_LOG)
            console.log(msg);
    }

    // Health lines: rare, and the only output worth having once the trace
    // above is switched off.  "which map drives the dot, why a gate refused,
    // lost access" - losing these made the release un-diagnosable.
    _note(msg) {
        console.log(msg);
    }

    // Watch the kernel touch device so we see the real release even when
    // the shell swallows TOUCH_END (long-press grabs, menus, ...).
    // Only MT-capable nodes matter (sysfs capabilities/abs bits 53/54/57);
    // re-scan periodically because device numbers churn on reconnects.
    _startTouchWatcher() {
        // Re-entrant on purpose: a second call (accumulated setting handler,
        // toggle while still on) used to reset _watchStreams without closing
        // the old streams, leaking fds and running parallel readers.
        if (this._watchStreams?.length)
            this._stopTouchWatcher();
        this._nodeSlot = new Map();
        this._kernelPos = new Map();
        this._evSlots = new Map();
        this._evRoutes = 0;
        this._evRouteIdMiss = 0;
        this._evRouteDrop = 0;
        this._evRouteKey = null;
        this._kernelFingers = 0;
        // Kernel contacts that are on the glass right now, as `node|slot`.
        this._liveSlots = new Set();
        // When each `node|slot` last reported TRACKING_ID=-1, so a new id on
        // that slot can be recognised as a re-registration (see RECHURN_MS).
        this._slotLiftAt = new Map();
        // The last calibration sample the feed accepted, for the "nothing new
        // was learned" test in _calFeed.  Per watch: see _stopTouchWatcher.
        this._lastFeed = null;
        this._calFeedBucket ??= new Map();
        // The queued touch decisions, created here so the teardown paths cannot
        // leave a half-built map.  `??=` on purpose: a re-entrant watcher start
        // (the same setting handled twice) must not orphan a park that still has
        // rings on screen - a queued decision is cancelled only by
        // _clearPendingDecisions().
        this._liftResolve ??= new Map();
        this._churnPending ??= new Map();
        this._stageClosed ??= new Map();
        // The freshness stamps belong to the watch that just ended.
        this._lastShow = null;
        this._lastKernelMove = null;
        this._lastClutterClose = null;
        // Set on the first ABS_MT_TRACKING_ID we see: whether this kernel
        // names contacts at all, which is how _watchdogTick decides between a
        // quiet retire and a release burst.  Re-learned per watcher.
        this._slotAware = false;
        this._mtNodes = new Set();
        this._evPosCount = 0;
        this._calPts = [];
        this._evCalByNode = new Map();
        try {
            const [ok, data] = GLib.file_get_contents(CALFILE);
            if (ok && data) {
                const str = typeof data === 'string'
                    ? data : new TextDecoder().decode(data);
                const o = JSON.parse(str);
                if (o && o.v === 4 && Array.isArray(o.samples))
                    this._calPts = o.samples.slice(-CAL_MAX);
            }
        } catch (e) { /* no saved calibration */ }
        this._evCalFitAll();
        if (DEBUG_LOG && this._evCalByNode.size)
            this._note(`TouchX: evcal loaded (persisted) nodes=${this._evCalByNode.size}`);
        this._watchStreams = [];
        this._watchedPaths = new Set();
        this._mtScan();
        this._mtTimer = GLib.timeout_add(GLib.PRIORITY_LOW, RESCAN_MS, () => {
            this._sig = null;
            this._mtScan();
            // The panel may have appeared since login: watching state
            // must follow the rescan, not only the first attempt.
            const ok = this._watchedPaths.size > 0;
            if (!this._watchOk && ok)
                this._note(`TouchX: watching recovered nodes=${ok}`);
            this._watchOk = ok;
            // Maps carry the layout they were fitted under: an old-layout
            // map is dropped inside _evCalFit, while a map for the current
            // layout survives even a failing refit, so the drawer dot no
            // longer blinks off at every rescan.
            this._pruneCal();
            this._evCalFitAll();
            this._stateNote();
            this._evRouteNote();
            return GLib.SOURCE_CONTINUE;
        });
        this._dbg(`TouchX: watching mt nodes, opened ${this._watchedPaths.size}`);
        return this._watchedPaths.size > 0;
    }

    // List /dev/input paths for devices whose EV_ABS capabilities include
    // ABS_MT_POSITION_X(53), Y(54) and TRACKING_ID(57).
    _mtNodesFromSysfs() {
        const paths = [];
        let inputs = 0, mt = 0;
        try {
            const dir = Gio.File.new_for_path('/sys/class/input');
            for (const info of dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null)) {
                const name = info.get_name();
                if (!/^input\d+$/.test(name))
                    continue;
                inputs++;
                const inDir = dir.get_child(name);
                let text = '';
                try {
                    const cap = inDir.get_child('capabilities/abs');
                    const ist = cap.read(null);
                    const b = ist.read_bytes(256, null);
                    if (b)
                        text = new TextDecoder().decode(b.toArray(0, b.get_size())).trim();
                } catch (e) { /* no abs caps */ }
                if (!text)
                    continue;
                try {
                    const m = BigInt(`0x${text}`);
                    const has = b => ((m >> BigInt(b)) & 1n) === 1n;
                    if (!has(53) || !has(54) || !has(57))
                        continue;
                } catch (e) {
                    continue;
                }
                mt++;
                for (const kid of inDir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null)) {
                    const kn = kid.get_name();
                    if (/^event\d+$/.test(kn))
                        paths.push(`/dev/input/${kn}`);
                }
            }
        } catch (e) {
            this._dbg(`TouchX: sysfs enumerate failed ${e}`);
        }
        this._dbg(`TouchX: sysfs scan inputs=${inputs} mt=${mt} nodes=${paths.join(',')}`);
        return paths;
    }

    _mtScan() {
        for (const path of this._mtNodesFromSysfs()) {
            if (this._watchedPaths.has(path))
                continue;
            try {
                const f = Gio.File.new_for_path(path);
                const ist = f.read(null);
                let s;
                try {
                    s = new Gio.DataInputStream(ist);
                } catch (e) {
                    s = new Gio.DataInputStream({ base_stream: ist });
                }
                this._watchStreams.push([path, s, new Gio.Cancellable()]);
                this._watchedPaths.add(path);
                this._readChunk(path, s, this._watchStreams.at(-1)[2]);
                this._dbg(`TouchX: watching ${path}`);
            } catch (e) {
                if (!this._openErrLogged) {
                    this._openErrLogged = true;
                    this._note(`TouchX: open fail ${path}: ${String(e).split('\n')[0]}`);
                }
            }
        }
    }

    // Forget and close the stream of one node.  Used when the read fails: the
    // path is dropped from `_watchedPaths` so a rescan may open it again, but the
    // old stream must not stay in `_watchStreams` behind that second open.
    _dropStream(node) {
        const i = (this._watchStreams ?? []).findIndex(([p]) => p === node);
        if (i < 0)
            return false;
        const [, stream, cancellable] = this._watchStreams[i];
        this._watchStreams.splice(i, 1);
        // Cancel first: a read that is still in flight makes close() return
        // G_IO_ERROR_PENDING, and the exception used to be swallowed - the fd stayed
        // open and the read chain kept going.
        try { cancellable?.cancel(); } catch (e) { /* ignore */ }
        try { stream.close(null); } catch (e) { /* ignore */ }
        return true;
    }

    // The read runs at HIGH, not DEFAULT_IDLE: an io source at idle priority is
    // only dispatched when nothing of higher priority is pending, and a drawer
    // animation keeps something pending every frame, so the kernel stream was
    // drained in ~0.5 s batches - `evpos` matched against a wall-clock evdev tap
    // lagged by median 543 ms / max 957 ms, which is both the dot jumping in one
    // step ("looks frozen") and the release burst landing a beat after the finger
    // lifts.  High-priority io sources are dispatched before the animation work.
    // Timeout priority is a different question and is *not* the same hazard: the
    // LOW timeouts in this file (_mtTimer, _liftResolve, _churnPending) do fire
    // during animations - measured: every defer answered within
    // 302.1 ms of a 300 ms deadline, and the 15 s rescan at 15.000 s +-0.05 in
    // sessions that were sliding drawers the whole time.
    _readChunk(node, stream, cancellable) {
        stream.read_bytes_async(EV_RECORD_BYTES * 64, GLib.PRIORITY_HIGH,
            cancellable ?? null, (src, res) => {
            // A watch that has been stopped must stop reading.  close() can be
            // refused while this callback is in flight (G_IO_ERROR_PENDING), so the
            // guard here is what actually ends the chain: without it the ripple=false
            // path kept parsing kernel events off a stream it had already given up
            // (one OFF window parsed hundreds of raw lines, and the health line
            // afterwards reported the drops those coordinates caused).
            if (!this._watchedPaths?.has(node))
                return;
            // And it must be *this* stream that is still registered.  A cancelled
            // read of a closed watch completes whenever data next arrives on that
            // path - which can be well after a re-entrant start has opened a new
            // stream for it (a double enable left the stale read of
            // the closed stream answered later, and its error path dropped the
            // live stream: kernel drive dead until the rescan re-opened it at
            // later).  A callback whose stream is no longer ours has nothing to
            // say about the current watch.
            if ((this._watchStreams ?? []).find(([p]) => p === node)?.[1] !== stream)
                return;
            let bytes = null;
            try {
                bytes = src.read_bytes_finish(res);
            } catch (e) {
                // Our own teardown raises G_IO_ERROR_CANCELLED on a read it cancelled.
                // That is not a broken device, and dropping the stream for it would
                // drop the watch that is running right now.
                if (e?.domain === Gio.IOErrorDomain &&
                    e?.code === Gio.IOErrorEnum.CANCELLED) {
                    this._dbg(`TouchX: cancelled read on ${node} (watch replaced)`);
                    return;
                }
                this._note(`TouchX: node error ${node}: ${String(e).split('\n')[0]}`);
                this._watchedPaths.delete(node);
                this._readRetries?.delete(node);
                // The stream object survives the error.  Without dropping it the
                // next rescan opens the same path a second time while the first
                // fd is still held (a node error followed by the next rescan opening
                // the same path again and a second
                // first event from it), so every failing node leaked a
                // stream for the rest of the session.
                this._dropStream(node);
                return;
            }
            if (bytes) {
                const count = bytes.get_size();
                if (count > 0) {
                    if (!this._seenNodes) this._seenNodes = new Set();
                    if (!this._seenNodes.has(node)) {
                        this._seenNodes.add(node);
                        this._dbg(`TouchX: first event from ${node}`);
                    }
                    const u8 = bytes.toArray(0, count);
                    this._parseEvents(node, u8, count);
                }
                this._readChunk(node, stream, cancellable);
            } else {
                // A short read must not end the watch: retry in a moment.
                this._dbg(`TouchX: no bytes from ${node}, retrying`);
                this._scheduleRead(node, stream, cancellable);
            }
        });
    }

    // A retry must not outlive its watch: without the source handle, turning
    // ripples off (or disabling) left a timer that fired a read on a closed
    // stream - one 'node error' per stopped watch.  One pending retry per node.
    _scheduleRead(node, stream, cancellable) {
        if (!this._readRetries)
            this._readRetries = new Map();
        const prev = this._readRetries.get(node);
        if (prev !== undefined)
            GLib.source_remove(prev);
        // PRIORITY_DEFAULT, not LOW: this timer belongs to the same read path as
        // _readChunk, so it should be dispatched with it.  The reason is ordering
        // only - a LOW timeout does fire while a drawer animation is running
        // (see the note above), so nothing here is waiting out starvation.
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, READ_RETRY_MS, () => {
            this._readRetries?.delete(node);
            if (this._watchedPaths?.has(node))
                this._readChunk(node, stream, cancellable);
            return GLib.SOURCE_REMOVE;
        });
        this._readRetries.set(node, id);
    }

    // The key for a kernel contact.  Slot numbers are per node, and this panel
    // exposes two nodes for the same controller, so the node is part of the key
    // everywhere a contact is identified (see _churnRelease for what happens when
    // it is not).
    _slotKey(node, slot) {
        return node + '|' + slot;
    }

    _parseEvents(node, data, count) {
        // `data` is the Uint8Array from read_bytes' toArray(): its own buffer,
        // byteOffset 0, so the 24-byte records map straight onto it.
        const dv = new DataView(data.buffer ?? data, data.byteOffset ?? 0, count);
        for (let i = 0; i + EV_RECORD_BYTES <= count; i += EV_RECORD_BYTES) {
            const type = dv.getUint16(i + 16, true);
            const code = dv.getUint16(i + 18, true);
            const value = dv.getInt32(i + 20, true);

            // Only devices that actually speak the MT protocol count;
            // mice/joysticks also emit EV_ABS and would pollute positions.
            if (type === 0x03 && code === 0x39)
                this._mtNodes.add(node);
            if (!this._mtNodes.has(node))
                continue;

            if (DEBUG_LOG && type === 0x03 && (code === 0x39 || code === 0x35 || code === 0x36 || code === 0x2f))
                this._dbg(`TouchX: raw ${node} code=${code} value=${value}`);

            if (type === 0x03) {                      // EV_ABS
                // ABS_MT_SLOT is 0x2f.  Comparing 0x2d here - and in the raw
                // trace filter above, which is why the bug was invisible to
                // the log - left _nodeSlot never written, so every contact
                // shared one 'node|0' record and each report mixed the two
                // fingers: the second contact's X was routed against the
                // first contact's Y (a point on neither finger), then its own
                // Y corrected it, so every dot jumped once per 40 ms report -
                // the jitter symptom.  Measured on the panel itself: sysfs
                // capabilities/abs declares bit 47 (0x260800000000003), a 40 s
                // live capture read 1738 SLOT events with values 0/1/2, and
                // code 45 exactly zero.
                if (code === 0x2f) {                  // ABS_MT_SLOT
                    if (!this._nodeSlot) this._nodeSlot = new Map();
                    this._nodeSlot.set(node, value);
                    const seen = this._evSlots;
                    if (!seen.has(node))
                        seen.set(node, new Set());
                    seen.get(node).add(value);      // health line, see _evRouteNote
                } else if (code === 0x39) {           // ABS_MT_TRACKING_ID
                    const sl = this._nodeSlot?.get(node) ?? 0;
                    const down = value >= 0;
                    const key = this._slotKey(node, sl);
                    const liftAt = this._slotLiftAt?.get(key);
                    const now = GLib.get_monotonic_time();
                    if (down) {
                        this._liveSlots.add(key);
                        // A tracking id on a slot this node lifted moments ago
                        // is a re-registration, not a new finger (RECHURN_MS).
                        // The lift stamp is handed to the churn as-is: the rings
                        // parked by B43-b are measured against the point *this*
                        // node|slot lifted from.  It is read before being
                        // consumed, so the re-registering key always carries its
                        // own reference (a wrong answer came from a park with
                        // no stamp at all, falling back to the pooled dot).
                        if (liftAt !== undefined &&
                            now - liftAt.t <= RECHURN_MS * 1000)
                            this._churnRelease(sl, liftAt);
                        this._slotLiftAt?.delete(key);
                    } else {
                        this._liveSlots.delete(key);
                        // Remember where the contact was when it lifted.  The
                        // parked rings of B43-a are judged against *this* point,
                        // not against whichever faded dot the pool happens to
                        // list first: in a rapid sequence several dots carry this
                        // id at once (a burst lasts `BURST_MS * settings.time`)
                        // and the first one is the oldest fade from the start of
                        // the run.  Measured: parked churns answered "moved
                        // 121-480px" while the contact itself had moved <=30px,
                        // so the trail of rings along the finger survived.
                        const q = this._kernelPos.get(key);
                        this._kernelPos.delete(key);
                        // This panel repeats every report inside one read batch, so
                        // several TRACKING_ID=-1 records arrive for the same slot with
                        // no position record in between (`code=57 value=-1`
                        // for slot 2 six times in 1 ms).  The first record deletes the
                        // position, so the rest would stamp undefined and drop the
                        // parked churn to the nearest-ring fallback - a 53 px move was
                        // judged "moved 567px" (reproduced offline: 2071 px).  Inside
                        // the RECHURN window a stamp that already has coordinates is
                        // kept and only its timestamp moves.
                        const prev = this._slotLiftAt.get(key);
                        if (q?.x === undefined && q?.y === undefined &&
                            prev?.x !== undefined && prev?.y !== undefined &&
                            now - prev.t <= RECHURN_MS * 1000) {
                            prev.t = now;
                        } else {
                            this._slotLiftAt.set(key, {
                                t: now, node, x: q?.x, y: q?.y,
                            });
                        }
                    }
                    // Set size, not a +/- counter: a batched read that misses a
                    // tracking-id event used to leave a phantom finger down
                    // forever, and that phantom kept stale dots alive and made
                    // every release look ambiguous (`others=10` while one
                    // contact was live).
                    this._kernelFingers = this._liveSlots.size;
                    // The kernel does name contacts on this node: worth
                    // remembering, because it decides how a dot the watchdog
                    // finds parked is retired (see _watchdogTick).
                    this._slotAware = true;
                    if (!down)
                        this._onKernelRelease(node, sl);
                } else if (code === 0x35) {           // ABS_MT_POSITION_X
                    const sl = this._nodeSlot?.get(node) ?? 0;
                    const q = this._kPos(node, sl);
                    q.x = value;
                    q.t = GLib.get_monotonic_time();
                    this._onKernelPosition(node, sl);
                } else if (code === 0x36) {           // ABS_MT_POSITION_Y
                    const sl = this._nodeSlot?.get(node) ?? 0;
                    const q = this._kPos(node, sl);
                    q.y = value;
                    q.t = GLib.get_monotonic_time();
                    this._onKernelPosition(node, sl);
                }
            }
        }
    }

    _kPos(node, slot) {
        const key = this._slotKey(node, slot);
        if (!this._kernelPos.has(key))
            this._kernelPos.set(key, { node });
        return this._kernelPos.get(key);
    }

    // Kernel reports a new position for `slot` on `node`: log it (for
    // calibration) and, once calibrated for that node, move the dot that the
    // coordinate belongs to with it (_kernelDot).  Each monitor's touch panel
    // is its own node, so raw coordinate spaces are strictly separate and
    // fitted independently.
    _onKernelPosition(node, slot) {
        const p = this._kernelPos.get(this._slotKey(node, slot));
        if (!p || p.x === undefined || p.y === undefined)
            return;
        this._evPosCount++;
        if (DEBUG_LOG && (this._evPosCount % LOG_EVERY) === 1) {
            this._dbg(`TouchX: evpos node=${node} slot=${slot} raw=${p.x},${p.y}`);
        }
        const cal = this._evCalByNode?.get(node);
        if (!cal) {
            // The kernel position arrived before/after the stage BEGIN
            // (async order varies): pair them here as the other direction.
            if (this._lastShow && !p.paired &&
                Math.abs(p.t - this._lastShow.t) < KERNEL_FRESH_MS * 1000 &&
                this._calAgree(node, this._lastShow.x, this._lastShow.y,
                    p.x, p.y)) {
                p.paired = true;
                this._calPts.push({
                    node,
                    x: this._lastShow.x, y: this._lastShow.y, rx: p.x, ry: p.y,
                    sig: this._layoutSig(),
                });
                this._lastShow = null;
                this._dbg(`TouchX: cal(stage-late) node=${node} raw=${p.x},${p.y}`);
                this._evCalFit(node);
                this._persistCalSoon();
            }
            return;
        }
        const sx = cal.ax + (p.x - cal.rx0) * cal.mx;
        const sy = cal.ay + (p.y - cal.ry0) * cal.my;
        const id = String(slot);
        // A parked churn is judged here, before anything consumes the coordinate:
        // this is the first position of the re-registered contact, and the distance
        // from the point that contact lifted is what separates a continuing finger
        // from a new tap elsewhere (B43-b).
        this._resolveChurn(id, sx, sy);
        const { dot: rip, why } = this._kernelDot(slot, sx, sy);
        if (!rip) {
            // Nothing accepted this coordinate: the contact it belongs to has
            // no dot here (Clutter opened fewer contacts than the kernel did),
            // or every candidate already has its own finger.  Counted, not
            // printed per report: these arrive every 35 ms while a sixth finger
            // is down, and the count is what says the route stopped feeding a
            // stranger's cursor.
            // But if the kernel itself says this contact is down, the missing dot
            // is not a leftover: it is a finger Clutter never opened.  The app
            // drawer's *folder* takes a modal grab before the press, so no
            // TOUCH_BEGIN reaches the stage handler - and `_show` is this
            // extension's only dot-creation path.  Measured: in one
            // window the kernel reported 24 contacts with
            // coordinates, `show` printed zero of them, `dropped` climbed 961 →
            // 1153 and every lift ended `kernel release slot=0 hidden=false`.  The
            // variant where only BEGIN is swallowed appears as
            // `update missed slot=0` (282 lines in that session): the stage's
            // coordinates had no owner either.
            //
            // Opening a dot here is not the hand-over B38 refused - a stranger's
            // cursor is still never fed.  It happens only for a slot the kernel
            // names as live and only when no dot holds that id, so the coordinate
            // gets a cursor of its own, released by the existing kernel-release
            // path (which now matches by id and bursts as usual).
            if (this._liveSlotHas(id) &&
                !(this._rippList ?? []).some(r => r._touchId === id)) {
                this._show('touch', sx, sy, id, true, node);
                // No free dot: the pool is exhausted, so this coordinate really
                // is unroutable and must still be counted as dropped.
                if (!(this._rippList ?? []).some(r => r._touchId === id)) {
                    this._evRouteDrop++;
                    if (DEBUG_LOG && (this._evRouteDrop % LOG_EVERY) === 1)
                        this._dbg(`TouchX: route slot=${slot} -> none ` +
                            `dropped=${this._evRouteDrop}`);
                    return;
                }
                this._evRoutes++;
                // The kernel drives this dot, so a stage update that arrives
                // right after must not move it out from under the raw stream.
                this._lastKernelMove = { id, t: GLib.get_monotonic_time() };
                return;
            }
            this._evRouteDrop++;
            if (DEBUG_LOG && (this._evRouteDrop % LOG_EVERY) === 1)
                this._dbg(`TouchX: route slot=${slot} -> none ` +
                    `dropped=${this._evRouteDrop}`);
            return;
        }

        this._evRoutes++;
        // Did the distance rule pick the dot the kernel slot did not
        // name?  Only interesting while slots are real, and the one
        // number that says how close two fingers got.
        if (rip._touchId !== String(slot))
            this._evRouteIdMiss++;
        // Which rule drove this coordinate.  A named route is the normal
        // case and is sampled; a fallback route is the interesting one -
        // it is what hands a dot to a finger it does not belong to - so
        // every one of them prints.
        if (DEBUG_LOG &&
            (why !== 'named' || (this._evPosCount % LOG_EVERY) === 1))
            this._dbg(`TouchX: route slot=${slot} ` +
                `dot=${(this._rippList ?? []).indexOf(rip)} ` +
                `id=${rip._touchId} via=${why}`);
        this._playAnimation('touch', rip, sx, sy, false);
        this._lastKernelMove = { id: rip._touchId,
            t: GLib.get_monotonic_time() };
        // The kernel also has to keep this dot's watchdog alive.  A
        // grabbed view (app drawer) delivers no TOUCH_UPDATE, so without
        // this the deadline set at TOUCH_BEGIN runs out ~6.5 s into a
        // contact that never lifted and bursts the dot mid-slide.
        this._armWatchdog(rip._touchId);
    }

    // Which ripple a kernel coordinate belongs to.  The kernel names the
    // contact by slot, and the stage's touchId is Clutter's get_slot(), i.e.
    // the same number on this panel: the dot holding that id is the finger
    // this coordinate came from, so identity wins first.  Nearest is kept as
    // the fallback for the cases identity cannot answer - a device or a stage
    // that numbers contacts differently (evroute idmiss was 1294/4888 here),
    // a map not fitted yet, a contact noticed only through this route.  A
    // coordinate is left unrouted when nothing accepts it - no dot, or only
    // dots that already have their own finger feeding them.
    // Distance alone was the rule until B36: after one finger lifted, the
    // other finger's coordinate was handed to the *lifted* dot whenever it sat
    // closer, so the release check saw the dot "moved" and let it live
    // (kernel release deferred slot=0; only slot=1 coordinates
    // followed; kernel release survived slot=0 - a cursor under
    // the wrong finger for 1.25 s).
    // Candidates are limited to dots something has moved inside DOT_IDLE_MS:
    // a dot nobody drives is a contact this panel closed without naming, and
    // leaving it in the pool means the sliding finger's coordinates go to that
    // leftover (the live dot then looks frozen).  The named dot is preferred
    // only while it is still being driven, so a stale dot that happens to hold
    // this slot number cannot impersonate a live finger.  If nothing is being
    // moved, every active dot is a candidate, so no coordinate is dropped.
    // "Active" means holding a touch id: a pooled dot with none is never a
    // candidate (see _setRipple).
    // A fallback dot may not be one the kernel already claims: `via=live` fed
    // 191 coordinates here into dots whose own finger was still down.  This
    // panel exposes two nodes for the same controller and
    // slot numbers collide across them, and a contact Clutter never opened
    // (six fingers, `show slot=5` twice) has no dot of its own - so its
    // coordinates went to whichever live dot sat closest, and that dot took two
    // fingers' X/Y in alternating reports and never released (`route slot=3
    // dot=0 id=0 via=live` for ~1 s beside `route slot=1 dot=0 via=named`).
    // A dot with its own live slot gets exactly one coordinate source; a
    // coordinate from a slot no dot claims is dropped rather than fed to
    // someone else's cursor.
    // Returns the dot and the rule that chose it (named | live | any | none),
    // so the DEBUG route line can show which of them drove a coordinate.
    _kernelDot(slot, sx, sy) {
        const now = GLib.get_monotonic_time();
        const id = String(slot);
        let named = null, namedDist = 0, live = null, liveDist = 0,
            any = null, anyDist = 0;
        for (const ripples of this._rippList ?? []) {
            if (!ripples._touchId)
                continue;
            // A dot whose lift is still undecided (_deferKernelRelease) has
            // been reported off the glass.  Handing it another finger's
            // coordinate is exactly what let a deferred release survive: the
            // check saw the dot move, kept it for DOT_IDLE_MS, and the new
            // finger's own dot appeared beside it - two cursors in one place.
            // Its own slot is the exception: while the kernel reports that
            // contact, the dot really is the finger still down.
            if (this._liftResolve?.has(ripples) &&
                !this._liveSlotHas(ripples._touchId))
                continue;
            // A dot the kernel still claims has one coordinate source - its own
            // slot.  Handing it another slot's coordinate (see the note above)
            // makes that cursor alternate between two fingers.
            if (ripples._touchId !== id && this._liveSlotHas(ripples._touchId))
                continue;
            const d = Math.abs(ripples._x - sx) + Math.abs(ripples._y - sy);
            if (any === null || d < anyDist) {
                any = ripples;
                anyDist = d;
            }
            if ((ripples._lastMoveAt ?? 0) > now - DOT_IDLE_MS * 1000) {
                if (live === null || d < liveDist) {
                    live = ripples;
                    liveDist = d;
                }
                if (ripples._touchId === id && (named === null || d < namedDist)) {
                    named = ripples;
                    namedDist = d;
                }
            }
        }
        if (named)
            return { dot: named, why: 'named' };
        if (live)
            return { dot: live, why: 'live' };
        if (any)
            return { dot: any, why: 'any' };
        return { dot: null, why: 'none' };
    }

    // Fingerprint of the current monitor arrangement.  The same raw
    // coordinate maps to different stage coordinates under different
    // layouts (e.g. when the virtual/secondary monitor is toggled or
    // scaling changes), so calibration samples must never be mixed
    // across layouts.
    // Cached: every calibration sample reads it, several times per event, and
    // it only changes when the arrangement changes.  Invalidated by
    // monitors-changed and by the periodic rescan.
    _layoutSig() {
        if (!this._sig)
            this._sig = this._layoutSigFresh();
        return this._sig;
    }

    _layoutSigFresh() {
        try {
            const parts = [global.stage.width, global.stage.height];
            const views = Main.layoutManager.monitorViews ?? [];
            for (const v of views)
                parts.push(Math.round(v.x), Math.round(v.y),
                    Math.round(v.width), Math.round(v.height));
            if (parts.length <= 2) {
                const pm = Main.layoutManager.primaryMonitor;
                if (pm)
                    parts.push(pm.x, pm.y, pm.width, pm.height);
            }
            return parts.join(';');
        } catch (e) {
            return 'na';
        }
    }

    _evCalFitAll() {
        const seen = new Set();
        for (const q of this._calPts ?? [])
            if (q && q.node)
                seen.add(q.node);
        for (const node of seen)
            this._evCalFit(node);
    }

    // Least-squares raw->stage calibration per panel node and per monitor
    // layout: samples from a different arrangement are ignored, and a fit
    // whose residuals exceed 250px for more than a quarter of the points
    // is rejected, so a wrong map never drives the dot.  Activation needs
    // >=6 samples with a >=1000px per-axis stage spread (two-point fits
    // are what made the dot sit at wrong positions).
    _evCalFit(node) {
        const cur = this._layoutSig();
        const held = this._evCalByNode?.get(node);
        if (held && held.sig !== cur) {
            // A map fitted under a different monitor arrangement is dead
            // data: the same raw point lands elsewhere on the stage now.
            this._evCalByNode?.delete(node);
            this._evCalReported?.delete(node);
        }
        let pts = (this._calPts ?? []).filter(q =>
            q && q.node === node && q.sig === cur &&
            Number.isFinite(q.x) && Number.isFinite(q.y) &&
            Number.isFinite(q.rx) && Number.isFinite(q.ry));
        if (pts.length < FIT_MIN_N)
            return;
        // Least-squares slope plus everything the gate below needs.
        const over = (list, vkey, rkey) => {
            const n = list.length;
            let mv = 0, mr = 0;
            for (const q of list) {
                mv += q[vkey];
                mr += q[rkey];
            }
            mv /= n;
            mr /= n;
            let cov = 0, vr = 0;
            for (const q of list) {
                const dv = q[vkey] - mv, dr = q[rkey] - mr;
                cov += dv * dr;
                vr += dr * dr;
            }
            if (!vr)
                return null;
            const slope = cov / vr;
            const b = mv - slope * mr;
            const vs = list.map(q => q[vkey]);
            const spread = Math.max(...vs) - Math.min(...vs);
            let bad = 0, worst = 0;
            for (const q of list) {
                const e = Math.abs(q[vkey] - (b + slope * q[rkey]));
                if (e > worst)
                    worst = e;
                if (e > FIT_REJECT_PX)
                    bad++;
            }
            return { slope, b, spread, bad, worst };
        };
        // A tiny spread cannot identify a slope at all; but a hard 1000px
        // floor blocked a perfect fit in practice (spreadY=987), so a
        // narrow band is accepted when it is near-exact: the panel->stage
        // map is genuinely linear, so clean data leaves <1px residuals at
        // any spread, while a wrong average slope (mixed-era leftovers)
        // cannot.  narrow=false lifts that last check for the heal pass
        // below, whose residuals are already capped at FIT_REJECT_PX.
        const good = (f, n, narrow) => !!f &&
            f.slope >= FIT_SLOPE_MIN && f.slope <= FIT_SLOPE_MAX &&
            f.spread >= FIT_MIN_SPREAD &&
            f.bad * FIT_REJECT_FACTOR <= n &&
            (!narrow || f.spread >= FIT_NARROW_SPREAD ||
                f.worst <= FIT_NARROW_MAX_ERR);
        const fx0 = over(pts, 'x', 'rx'), fy0 = over(pts, 'y', 'ry');
        if (!fx0 || !fy0)
            return;
        let fx = fx0, fy = fy0, active = pts, healed = false;
        if (!good(fx, pts.length, true) || !good(fy, pts.length, true)) {
            // The majority disagrees with the mean line: that is what an
            // old feed era looks like, when stage points got paired with
            // the other panel's raw positions.  Keep the samples that
            // still agree with the line, refit on those, and drop the
            // rest from the saved file so the poison does not outlive the
            // sample cap.
            const keepSet = new Set(pts.filter(q =>
                Math.abs(q.x - (fx.b + fx.slope * q.rx)) <= FIT_REJECT_PX &&
                Math.abs(q.y - (fy.b + fy.slope * q.ry)) <= FIT_REJECT_PX));
            if (keepSet.size < FIT_MIN_N) {
                this._evCalRejectNote(node, pts, fx, fy);
                return;
            }
            const keep = pts.filter(q => keepSet.has(q));
            const hfx = over(keep, 'x', 'rx'), hfy = over(keep, 'y', 'ry');
            if (!good(hfx, keep.length, false) ||
                !good(hfy, keep.length, false)) {
                this._evCalRejectNote(node, pts, fx, fy);
                return;
            }
            this._calPts = (this._calPts ?? [])
                .filter(q => q.node !== node || q.sig !== cur ||
                    keepSet.has(q));
            this._persistCalSoon();
            fx = hfx;
            fy = hfy;
            active = keep;
            healed = true;
        }
        // Worst residual of this candidate, and whether it is a map we can
        // trust (see FIT_TRUST_PX).
        let ex = 0, ey = 0;
        for (const q of active) {
            ex = Math.max(ex, Math.abs(q.x - (fx.b + fx.slope * q.rx)));
            ey = Math.max(ey, Math.abs(q.y - (fy.b + fy.slope * q.ry)));
        }
        const exact = ex <= FIT_TRUST_PX && ey <= FIT_TRUST_PX;
        const live = this._evCalByNode?.get(node);
        if (live?.trusted && !exact) {
            // Erosion guard.  The map driving the dot was learned to
            // FIT_TRUST_PX exactness, so a refit that cannot say the same
            // is the sample set going bad, not the panel moving: keep the
            // trusted map, do not average the two.  The samples themselves
            // already went through _calAgree, and a heal pass that trimmed
            // them ran above, so this is the last line of defense.
            const line = `TouchX: evcal hold node=${node} n=${active.length} ` +
                `slopes=${fx.slope.toFixed(5)},${fy.slope.toFixed(5)} ` +
                `err=${ex | 0},${ey | 0}`;
            if (this._evCalHoldLogged?.get(node) !== line) {
                if (!this._evCalHoldLogged)
                    this._evCalHoldLogged = new Map();
                this._evCalHoldLogged.set(node, line);
                this._note(line);
            }
            return;
        }
        const r0 = active[0].rx, s0 = active[0].ry;
        this._evCalByNode?.set(node, {
            rx0: r0, ry0: s0,
            ax: fx.b + fx.slope * r0, ay: fy.b + fy.slope * s0,
            mx: fx.slope, my: fy.slope,
            sig: cur,
            trusted: exact,
        });
        // Report a map that changed, not the same map every rescan: this is
        // the line that says whether the dot can be trusted.
        const stamp = [fx.slope.toFixed(5), fy.slope.toFixed(5),
            Math.round(fx.b), Math.round(fy.b), cur,
            healed ? 'healed' : '', exact ? 'trusted' : ''].join('|');
        if (this._evCalReported?.get(node) !== stamp) {
            if (!this._evCalReported)
                this._evCalReported = new Map();
            this._evCalReported.set(node, stamp);
            this._note(`TouchX: evcal ${healed ? 'healed' : 'fit'} ` +
                `node=${node} n=${active.length} ` +
                `slopes=${fx.slope.toFixed(5)},${fy.slope.toFixed(5)} ` +
                `maxErr=${ex | 0},${ey | 0}${exact ? ' trusted' : ''}`);
        }
    }

    // Fit failure is worth a line (it is why a drawer does not follow), but
    // only when the facts changed.  It never costs a working map: a map for
    // the current arrangement survives a rejected refit, so the dot does
    // not blink off every rescan.
    _evCalRejectNote(node, pts, fx, fy) {
        let line = `TouchX: evcal reject node=${node} n=${pts.length} ` +
            `slopes=${fx.slope.toFixed(5)},${fy.slope.toFixed(5)} ` +
            `bad=${fx.bad},${fy.bad} worst=${fx.worst | 0},${fy.worst | 0} ` +
            `spread=${fx.spread | 0},${fy.spread | 0}`;
        if (this._evCalByNode?.has(node))
            line += ' (map kept)';
        if (this._evCalRejectLogged?.get(node) === line)
            return;
        if (!this._evCalRejectLogged)
            this._evCalRejectLogged = new Map();
        this._evCalRejectLogged.set(node, line);
        this._note(line);
    }

    // Every calibration pairing goes through here, so this is where the
    // pairing ambiguity is refused: a pairing carries no contact number
    // (_lastShow holds only x, y, t), so while two or more dots are live the
    // raw point we are about to pair belongs to whichever finger moved last,
    // and stage-B-against-raw-A is the swap that erodes the map.  Multiple-
    // contact pairs are skipped entirely; single-contact touches learn plenty
    // inside a few minutes.
    // Then, once a map is learned, stage/raw pairs that disagree with it by
    // more than the tolerance are era artifacts (one side came from another
    // panel) and must not re-poison the fit.
    _calAgree(node, x, y, rx, ry) {
        if ((this._rippList ?? []).filter(r => r._touchId)
            .length !== 1)
            return false;
        const cal = this._evCalByNode?.get(node);
        if (!cal)
            return true;
        return Math.abs(cal.ax + (rx - cal.rx0) * cal.mx - x) <=
                CAL_MAP_TOL_PX &&
            Math.abs(cal.ay + (ry - cal.ry0) * cal.my - y) <=
                CAL_MAP_TOL_PX;
    }

    // One-line health summary.  Both regressions this code once hid -
    // "no drawer follow" and "which map drives what" - are now readable
    // from a single line without DEBUG_LOG: it prints at enable and on
    // every rescan, and only when something actually changed, so even its
    // absence is evidence.  A map printed as "@sx,sy*" is a trusted map
    // (fit inside FIT_TRUST_PX): the erosion lock now refuses any refit
    // that cannot say the same.
    _stateNote() {
        const maps = [...(this._evCalByNode ?? [])]
            .map(([n, m]) => `${n.replace(/^\/dev\/input\//, '')}@` +
                `${(m.mx ?? 0).toFixed(4)},${(m.my ?? 0).toFixed(4)}` +
                (m.trusted ? '*' : ''))
            .join(' ');
        const line = `TouchX: state watch=${this._watchOk ? 'ok' : 'off'} ` +
            `nodes=${this._watchedPaths?.size ?? 0} ` +
            `maps=${maps.length ? maps : 'none'} ` +
            `samples=${this._calPts?.length ?? 0} sig=${this._layoutSig()}`;
        if (this._stateLine === line)
            return;
        this._stateLine = line;
        this._note(line);
    }

    // Routing health, from the same one-line-per-change discipline as
    // _stateNote: the release build has DEBUG_LOG off, so without this the
    // journal holds no evidence at all about how coordinates are being
    // routed.  'slots' is proof the ABS_MT_SLOT parse is alive (a panel that
    // really never names a contact prints eventN:0 only, and nearest-dot is
    // then the only possible rule); 'idmiss' counts the coordinates the
    // distance rule gave to a dot the kernel slot did not name - the one
    // number that says how close two fingers got, and the only runtime check
    // on the swap that nearest-dot can still get wrong.  'dropped' counts the
    // coordinates no dot accepted: a stable nonzero dropped with idmiss 0
    // means the kernel reported contacts Clutter never opened and they are
    // being ignored rather than fed to another finger's cursor.  Prints at enable
    // and on every rescan, and only when slots, idmiss or the dropped bucket
    // changed.
    _evRouteNote() {
        const slots = [...(this._evSlots ?? [])]
            .map(([n, s]) => `${n.replace(/^\/dev\/input\//, '')}:` +
                [...s].sort((a, b) => a - b).join('/'))
            .join(' ');
        const miss = this._evRouteIdMiss ?? 0;
        const drop = this._evRouteDrop ?? 0;
        // The bucket, not the count: `dropped` climbs every report while a
        // stranger's coordinates are being refused, and the line would print once
        // per report if it keyed on the number.  Keying on slots+idmiss alone left
        // a session that was losing coordinates looking healthy.
        const bucket = drop === 0 ? '0'
            : drop < 100 ? 'few' : drop < 1000 ? 'some' : 'many';
        const key = `${slots} miss=${miss ? (miss < 10 ? 'few' : 'many') : '0'} ` +
            `drop=${bucket}`;
        if (this._evRouteKey === key)
            return;
        this._evRouteKey = key;
        this._note(`TouchX: evroute slots=${slots.length ? slots : 'none'} ` +
            `routes=${this._evRoutes ?? 0} idmiss=${miss} ` +
            `dropped=${drop}`);
    }

    // Log how far calibration is from activating: the gate that refused a
    // node is the reason a drawer does not follow, so it must survive DEBUG_LOG
    // being off.
    _calProgress(node) {
        // Only worth measuring while the node has no map: with a learned map
        // this walked and sorted the sample list on every single update.
        if (this._evCalByNode?.has(node))
            return;
        const pts = (this._calPts ?? []).filter(q =>
            q && q.node === node && q.sig === this._layoutSig());
        let sx = 0, sy = 0;
        if (pts.length > 1) {
            const xs = pts.map(q => q.x), ys = pts.map(q => q.y);
            sx = Math.max(...xs) - Math.min(...xs);
            sy = Math.max(...ys) - Math.min(...ys);
        }
        if (!this._calProgCount)
            this._calProgCount = new Map();
        if (this._calProgCount.get(node) !== pts.length &&
            pts.length % CAL_PROGRESS_STEP === 0) {
            this._calProgCount.set(node, pts.length);
            this._note(`TouchX: evcal pending node=${node} n=${pts.length} ` +
                `spreadX=${sx} spreadY=${sy} ` +
                `(need n>=${FIT_MIN_N}, spread>=${FIT_MIN_SPREAD}, ` +
                `residual<=${FIT_NARROW_MAX_ERR} when <${FIT_NARROW_SPREAD})`);
        }
    }

    _persistCal() {
        if (!this._calPts?.length)
            return;
        try {
            GLib.file_set_contents(CALFILE, JSON.stringify({
                v: 4, samples: this._calPts,
            }));
        } catch (e) { /* ignore */ }
    }

    // Save soon, not on every sample: writing the file per touch update puts
    // synchronous I/O directly in the touch path.
    _persistCalSoon() {
        if (this._calSave)
            return;
        this._calSave = GLib.timeout_add(GLib.PRIORITY_LOW, CAL_SAVE_MS, () => {
            this._calSave = null;
            this._persistCal();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Keep the sample budget usable.  Samples for the current layout are
    // never dropped; leftovers from layouts that are gone keep only their
    // most recent CAL_STALE_KEEP per node, so toggling an arrangement back
    // still has something to refit from instead of filling the budget with
    // samples that can never match again.
    _pruneCal() {
        const cur = this._layoutSig();
        const perNode = new Map();
        const keep = [];
        for (let i = (this._calPts?.length ?? 0) - 1; i >= 0; i--) {
            const q = this._calPts[i];
            if (q.sig !== cur) {
                const n = perNode.get(q.node) ?? 0;
                if (n >= CAL_STALE_KEEP)
                    continue;
                perNode.set(q.node, n + 1);
            }
            keep.push(q);
        }
        keep.reverse();
        if (keep.length !== (this._calPts?.length ?? 0))
            this._calPts = keep;
    }

    // When the kernel is driving the dot, incoming stage updates are ground
    // truth: feed them as calibration samples so the fit self-corrects.
    _calFeed(x, y) {
        if ((this._calPts?.length ?? 0) >= CAL_MAX) {
            this._pruneCal();
            if ((this._calPts?.length ?? 0) >= CAL_MAX)
                return;
        }
        let p = null;
        const now = GLib.get_monotonic_time();
        for (const q of this._kernelPos?.values() ?? [])
            if (q.x !== undefined && q.y !== undefined && q.t &&
                now - q.t < KERNEL_FRESH_MS * 1000 && (!p || q.t > p.t))
                p = q;
        if (!p)
            return;
        if (!this._calAgree(p.node, x, y, p.x, p.y))
            return;
        const L = this._lastFeed;
        if (L && Math.abs(x - L.x) < CAL_FEED_MIN_PX &&
            Math.abs(y - L.y) < CAL_FEED_MIN_PX &&
            Math.abs(p.x - L.rx) < CAL_FEED_SKIP_RAW &&
            Math.abs(p.y - L.ry) < CAL_FEED_SKIP_RAW)
            return;
        // With no reference yet - the first touch of a watch - the drift guards
        // below compare against a sample that does not exist, so the pair used to
        // be dropped silently and only the reference was stored: after a watcher
        // restart learning started one sample late.  `_calAgree` above is the
        // guard a first sample can have, and it is the same one the stage
        // pairing in _show/_onKernelPosition uses.
        if (L === null || (Math.abs(p.x - L.rx) < CAL_FEED_MAX_RAW &&
                           Math.abs(p.y - L.ry) < CAL_FEED_MAX_RAW)) {
            this._calPts.push({
                node: p.node, x, y, rx: p.x, ry: p.y,
                sig: this._layoutSig(),
            });
            this._lastFeed = { x, y, rx: p.x, ry: p.y };
            this._evCalFit(p.node);
            this._persistCalSoon();
            this._calProgress(p.node);
            this._calFeedNote(p.node, x, y, p.x, p.y);
            return;
        }
        this._lastFeed = { x, y, rx: p.x, ry: p.y };
    }

    // Say that calibration is still learning.  Without this the release build has
    // no evidence of it at all: `cal node=` is printed only where the stage
    // pairing runs and `cal(stage-late)` only in the other direction, so once a
    // node is fitted a whole session can feed dozens of samples and print none
    // (measured: `cal node=` printed 0 lines while the sample file grew).
    // A health line, one per CAL_FEED_STEP samples of a node, so a long slide
    // cannot bury it.
    _calFeedNote(node, x, y, rx, ry) {
        const cur = this._layoutSig();
        const n = (this._calPts ?? []).filter(q =>
            q.node === node && q.sig === cur).length;
        if (this._calFeedBucket.get(node) === Math.floor(n / CAL_FEED_STEP))
            return;
        this._calFeedBucket.set(node, Math.floor(n / CAL_FEED_STEP));
        this._note(`TouchX: evcal feed node=${node} n=${n} ` +
            `last=${Math.round(x)},${Math.round(y)} raw=${rx},${ry} ` +
            `total=${this._calPts?.length ?? 0}`);
    }

    // Does a kernel contact with this slot number exist right now?  Clutter's
    // touchId is the same number on this panel, so a dot whose id answers true
    // here belongs to a finger that is genuinely still on the glass.  Dots
    // that do not are leftovers - a grabbed view that never sent TOUCH_END, an
    // id an earlier route took over - and counting them as "another finger"
    // deferred every single-finger release by LIFT_RESOLVE_MS (measured
    // others=10 on the app drawer while only one contact was live).
    _liveSlotHas(id) {
        for (const key of this._liveSlots ?? [])
            if (key.slice(key.lastIndexOf('|') + 1) === id)
                return true;
        return false;
    }

    // This panel closes a contact without saying which finger left the
    // glass, so a release that arrives while other touches are still live
    // cannot be trusted: bursting right here is the "lift the later finger
    // first and the earlier finger's dot goes off in place" failure.  Defer
    // the decision and let the evidence settle it - a dot that keeps being
    // moved after the release belongs to the finger still on the glass.
    _onKernelRelease(node, slot) {
        const id = String(slot);
        const dots = this._rippList ?? [];
        let matched = null, others = 0;
        for (const ripples of dots) {
            if (ripples._touchId === id)
                matched = ripples;
            else if (ripples._touchId && this._liveSlotHas(ripples._touchId))
                others++;
        }
        // The stage closing a contact just now means Clutter's touch-end for
        // one of the touches arrived first, so this kernel release is either
        // that same touch (already handled) or another finger's - and the
        // matched dot cannot be the answer unless it keeps moving.
        const justClosed = this._lastClutterClose &&
            GLib.get_monotonic_time() - this._lastClutterClose.t <
            LIFT_RESOLVE_MS * 1000;
        // `live=` is what the kernel still claims after this lift: 0 means no
        // finger is on the glass, so nothing can move a dot and the wait below
        // is pure latency (see _resolvePendingLifts).
        const live = this._liveSlots?.size ?? 0;
        if (matched && (others > 0 || justClosed)) {
            this._deferKernelRelease(matched);
            this._dbg(`TouchX: kernel release deferred slot=${slot} ` +
                `others=${others} justClosed=${justClosed ? 1 : 0} live=${live}`);
            if (live === 0)
                this._resolvePendingLifts('all lifted');
            return;
        }
        // The fallback below may refuse; `held` is the dot it refused to take.
        let held = null;
        if (!matched) {
            // Clutter slot != kernel slot: hide the only active dot.  With the
            // free dots no longer counted (see _setRipple), "active" really
            // means "a dot someone owns", so this branch can fire again - it
            // never did while every pooled dot looked active.
            //
            // Not, however, when the kernel still names that dot's contact:
            // this panel lifts contacts Clutter never opened a dot for - the
            // drawer grab swallows their TOUCH_BEGIN - so a lift of one of them
            // has no dot of its own, and the fallback would burst the finger
            // that is still down.  Measured on the app drawer, three
            // long-presses in a row: `kernel release slot=1
            // hidden=true` while slot 0 stayed live, and 189
            // `update missed slot=0` followed for the finger whose cursor had
            // just been taken away under the second finger's tap
            // (the cursor vanishes during a long press when another finger touches).  A dot whose
            // slot the kernel claims waits for its own tracking-id event; the
            // watchdog's `slot live` hold is what keeps it until then.
            const active = dots.filter(r => r._touchId);
            if (active.length === 1) {
                if (this._liveSlotHas(active[0]._touchId))
                    held = active[0];
                else
                    matched = active[0];
            }
        }
        if (matched) {
            this._releaseRipple(matched);
            this._dbg(`TouchX: kernel release slot=${slot} hidden=true`);
        } else
            this._dbg(`TouchX: kernel release slot=${slot} hidden=false` +
                (held ? ` (live dot=${dots.indexOf(held)} held)` : ''));
        // A dot deferred earlier while another finger was down is settled here
        // too: this lift is the one that empties the live set.
        if ((this._liveSlots?.size ?? 0) === 0)
            this._resolvePendingLifts('all lifted');
    }

    // Grace period for an ambiguous kernel release.  At the deadline the dot
    // has either been moved (that finger never left: keep the dot) or been
    // hidden by Clutter in the meantime (nothing to do), or it really was
    // the contact that closed: burst it then.
    // One timer per dot, not one for the whole extension: two fingers that
    // lift a few ms apart must not cancel each other's decision.  With a single
    // source the second release removed the first dot's timer, so that dot was
    // never resolved at LIFT_RESOLVE_MS and stayed visible until the watchdog
    // abandoned it - measured on the app drawer: slot 1 deferred,
    // slot 2's release cancelled the timer, hide at
    // 1484 ms later, a cursor nobody was touching.
    // The dot whose lift decision is queued for this touch id, or null.  Used
    // by the watchdog, which must not retire a dot that is still being asked
    // about (see _watchdogTick).
    _pendingLiftFor(touchId) {
        const resolve = this._liftResolve;
        if (!resolve || resolve.size === 0)
            return null;
        for (const [ripples] of resolve) {
            if (ripples._touchId === touchId)
                return ripples;
        }
        return null;
    }

    // Switch a release burst off.  The ring was painted for a "lift" that was
    // really a re-registration, so it sits where a finger still is; taking it
    // back also clears the two fields `_churnRelease` searches by, so a second
    // churn cannot report the same cancellation twice.
    _takeBackRing(ripples) {
        for (const r of [ripples._ripple1, ripples._ripple2, ripples._ripple3]) {
            r.remove_all_transitions();
            r.visible = false;
        }
        ripples._burstUntil = null;
        ripples._releasedSlot = null;
    }

    // Park the rings a churn may need to cancel, plus the point the contact
    // lifted from (`lift`, the stamp of the caller's own node|slot key - see
    // _churnRelease).  A kernel-originated dot (B42-a) lives in a view whose stage
    // never sends TOUCH_END, so the `_stageClosed` test in `_churnRelease` cannot
    // answer for it, and the re-registered contact's coordinates have not arrived
    // at the tracking-id event.  The decision happens at that first coordinate
    // (`_resolveChurn`); if none arrives within RECHURN_MS the finger stayed put
    // and nothing else will report it, so the rings go back as a churn.
    // All matching rings are parked together - during a slide or a rapid tap the
    // pool holds several bursts for one id at once, and a trail of rings is what
    // stays visible if only one of them is taken back.
    _deferChurn(id, lift, rings) {
        const pending = this._churnPending;
        const old = pending.get(id);
        if (old?.timer !== undefined)
            GLib.source_remove(old.timer);
        // One entry per dot.  A second park for the same id used to append the
        // ring it already held: `_takeBackRing` clears the ownership mark, so the
        // duplicate counted nothing, but the nearest-ring fallback scanned it
        // twice and the park kept a list longer than what is on screen.
        const parked = [...(old?.rings ?? [])];
        for (const r of rings)
            if (!parked.includes(r))
                parked.push(r);
        const entry = { lift, rings: parked };
        entry.timer = GLib.timeout_add(GLib.PRIORITY_LOW, RECHURN_MS, () => {
            const p = this._churnPending?.get(id);
            if (!p)
                return GLib.SOURCE_REMOVE;
            this._churnPending.delete(id);
            const c = this._takeBackPark(id, p.rings);
            if (c)
                this._dbg(`TouchX: kernel lift churned slot=${id} ` +
                    `(no position within ${RECHURN_MS}ms, ${c} ring cancelled)`);
            return GLib.SOURCE_REMOVE;
        });
        pending.set(id, entry);
        // The journal has to show the pause: without this line a burst that is
        // still on screen looks like a churn that was already resolved.
        this._dbg(`TouchX: kernel lift churned slot=${id} (deferred, awaiting position)`);
    }

    // Take back every parked ring that is still animating.  Re-checks ownership
    // markers per ring: `_show` clears them when a dot is handed to a new finger,
    // and a fade that already finished is not something we cancelled.
    _takeBackPark(id, rings) {
        const now = GLib.get_monotonic_time();
        let n = 0;
        for (const ripples of rings) {
            if (ripples._releasedSlot !== id || !ripples._burstUntil)
                continue;
            if (now > ripples._burstUntil)
                continue;
            this._takeBackRing(ripples);
            n++;
        }
        return n;
    }

    // Judge a parked churn by how far the re-registered contact actually moved:
    // its first coordinate against the point it lifted from.  Near = the contact
    // never left, so every ring parked for it was painted under a finger that is
    // still down and goes back.  Far = a new touch elsewhere, whose fade the user
    // asked for and must survive.  Manhattan, like `_kernelDot`.
    // Returns true when the parked decision was consumed as a churn.
    _resolveChurn(id, sx, sy) {
        const p = this._churnPending?.get(id);
        if (!p)
            return false;
        if (p.timer !== undefined)
            GLib.source_remove(p.timer);
        this._churnPending.delete(id);

        // Lift coordinates are raw panel values; map them with the fit of the
        // node that lifted, so the comparison happens in stage pixels.
        let d = null;
        const cal = this._evCalByNode?.get(p.lift?.node);
        if (cal && p.lift?.x !== undefined && p.lift?.y !== undefined)
            d = Math.abs(sx - (cal.ax + (p.lift.x - cal.rx0) * cal.mx)) +
                Math.abs(sy - (cal.ay + (p.lift.y - cal.ry0) * cal.my));
        else if (p.rings.length)
            // No lift position (a contact lifted before it reported coordinates)
            // or no map for that node: the nearest parked ring is the floor this
            // rule had before B43-b.
            for (const r of p.rings) {
                const dd = Math.abs(sx - r._x) + Math.abs(sy - r._y);
                if (d === null || dd < d)
                    d = dd;
            }
        if (d === null)
            return true;          // nothing to judge: drop the park quietly

        if (d <= CHURN_MOVE_PX) {
            const c = this._takeBackPark(id, p.rings);
            this._dbg(`TouchX: kernel lift churned slot=${id} ` +
                (c ? `(near ${Math.round(d)}px, ${c} ring cancelled)`
                   : `(near ${Math.round(d)}px, nothing to cancel)`));
            return true;
        }
        this._dbg(`TouchX: kernel lift re-tap slot=${id} ` +
            `(moved ${Math.round(d)}px, ring kept)`);
        return false;
    }

    // A kernel contact that lifts and immediately gets a new tracking id on the
    // same slot did not leave the glass (see RECHURN_MS): the panel re-registers
    // it, Clutter sends a fresh TOUCH_BEGIN, and the finger keeps sliding.  The
    // release we saw for it is therefore not a release: drop any decision still
    // queued for that dot, and take back a ring that was already painted.  What
    // separates this from a genuine quick re-tap is the stage: a real lift is
    // followed by a TOUCH_END that names this id, a churn is not - measured in
    // the drawer/menu window (`deferred slot=1` and
    // `reuse slot=1 dropped dot=1 pending=yes` every ~230 ms, no `hide slot=1`
    // in between, the ring finally painting 1.35 s late).
    // `lift` is the stamp of the *caller's* `node|slot` key: slot numbers are
    // per node, and this panel exposes two nodes for the same controller
    // and so searching `_slotLiftAt` by slot number alone -
    // the shape B43-b had - lets one node's lift become the reference for the
    // other node's contact and mis-judges a 35 px move as a far re-tap.
    // The close has to be read from `_stageClosed`, not from `_lastClutterClose`:
    // the kernel release this panel answers first has already freed the dot, so
    // the `_hideRipple` that would record the close finds nothing.  Measured:
    // 185 rings were taken back and 180 of them belonged to contacts the stage
    // had closed inside the window - the guard was blind for every release the
    // kernel answered first, which is what made a quick re-tap erase the
    // previous tap's fade (the previous animation cut by a fast tap); the fade
    // survived only the 8 times Clutter's TOUCH_END beat the kernel lift.
    _churnRelease(slot, lift) {
        const id = String(slot);
        const now = GLib.get_monotonic_time();
        const closed = this._stageClosed?.get(id);
        if (closed !== undefined && now - closed <= RECHURN_MS * 1000) {
            // The stage named this id as closed before the re-registration: a
            // real release followed by a quick new touch, not a contact that
            // never left.  Its fade is the ring the user just asked for, and
            // the journal has to say so - without this line a kept ring looks
            // in the log like a churn that had nothing to undo.
            this._dbg(`TouchX: kernel lift re-tap slot=${id} ` +
                `(stage closed ${Math.round((now - closed) / 1000)}ms ago, ring kept)`);
            return false;
        }

        const pend = this._pendingLiftFor(id);
        if (pend) {
            const timer = this._liftResolve?.get(pend);
            if (timer !== undefined)
                GLib.source_remove(timer);
            this._liftResolve?.delete(pend);
            pend._liftDeferredAt = null;
            pend._liftResolveUntil = null;
            // Marks the dot as "the same finger, still down", so the stage
            // BEGIN that follows does not push it aside (see _show).
            pend._churnAt = now;
            this._dbg(`TouchX: kernel lift churned slot=${id} ` +
                `(re-registered, decision dropped)`);
            return true;
        }
        let parked = null, cancelled = false;
        for (const ripples of this._rippList ?? []) {
            if (ripples._releasedSlot !== id || !ripples._burstUntil)
                continue;
            const age = now - (ripples._lastReleaseAt ?? 0);
            if (age > RECHURN_MS * 1000)
                continue;
            // A burst whose fade has already finished is not on screen, so
            // there is nothing to take back: saying "cancelled" for it would
            // be a lie in the journal.
            if (now > ripples._burstUntil)
                continue;
            // B43-b: park every ring this id painted that is still animating and
            // decide once, by where the contact lifted.  Only kernel-originated
            // rings wait: a stage-owned one still has the END rule behind it, and
            // B40-b's immediate cancellation of the ring under the finger is what
            // keeps a slide from bursting along its path.
            if (ripples._releasedKernel) {
                parked ??= [];
                parked.push(ripples);
                continue;
            }
            if (cancelled)
                continue;
            cancelled = true;
            this._takeBackRing(ripples);
            this._dbg(`TouchX: kernel lift churned slot=${id} ` +
                `(re-registered, ring cancelled ${Math.round(age / 1000)}ms after release)`);
        }
        if (parked) {
            this._deferChurn(id, lift, parked);
            return true;
        }
        if (cancelled)
            return true;
        // A dot that still holds this id, with nothing queued or painted for it:
        // the kernel release could not match it (its id is a Clutter slot this
        // panel does not name as a kernel slot), and the stage did not close it
        // either - so it is the same finger, still down.  Marking it is what
        // keeps `_show` from pushing it aside on the fresh TOUCH_BEGIN: without
        // the mark all three actors are hidden and re-shown once per cycle and
        // the cursor flickers while the finger never left the glass:
        // `reuse slot=1 dropped dot=1 pending=yes` every ~230 ms).
        const owner = (this._rippList ?? []).find(r => r._touchId === id);
        if (owner) {
            owner._churnAt = now;
            this._dbg(`TouchX: kernel lift churned slot=${id} (continuing, dot kept)`);
            return true;
        }
        return false;
    }

    _deferKernelRelease(ripples) {
        const deferT = GLib.get_monotonic_time();
        // The deadline itself is kept on the dot so a sweep (below) and the
        // watchdog can ask the same question the timer asks, without
        // duplicating the closure.
        ripples._liftDeferredAt = deferT;
        ripples._liftResolveUntil = deferT + LIFT_RESOLVE_MS * 1000;
        const resolve = this._liftResolve;
        const prev = resolve.get(ripples);
        if (prev !== undefined)
            GLib.source_remove(prev);
        resolve.set(ripples, GLib.timeout_add(GLib.PRIORITY_LOW,
            LIFT_RESOLVE_MS, () => {
                resolve.delete(ripples);
                const id = ripples._touchId;
                if (!id)
                    return GLib.SOURCE_REMOVE;   // nobody owns this dot any more
                const moved = (ripples._lastMoveAt ?? 0) >= deferT ||
                    (this._lastKernelMove?.id === id &&
                        this._lastKernelMove.t >= deferT);
                if (moved) {
                    this._dbg(`TouchX: kernel release survived slot=${id}`);
                    return GLib.SOURCE_REMOVE;
                }
                this._releaseRipple(ripples);
                this._dbg(`TouchX: kernel release burst-after-defer slot=${id}`);
                return GLib.SOURCE_REMOVE;
            }));
    }

    // Settle every lift decision still waiting, now rather than at the timer's
    // deadline.  The grace period exists because a dot may still be handed a
    // coordinate by a finger that never lifted - once the kernel reports no
    // contact at all, that cannot happen, so the wait is pure latency.  Two
    // fingers that lift in the same report are the case this fixes: the first
    // lift is deferred because its sibling's tracking-id event has not been
    // processed yet (the raw loop deletes one slot at a time), and the second
    // lift empties the live set, so both dots burst in the same callback
    // instead of one bursting LIFT_RESOLVE_MS later.
    // Measured: 53 defers, 34 of them with a finger still on
    // the glass, every one of them ending as `burst-after-defer` exactly 301 ms
    // late; the other 19 emptied the live set and could have burst immediately.
    _resolvePendingLifts(reason) {
        const resolve = this._liftResolve;
        if (!resolve || resolve.size === 0)
            return;
        for (const [ripples, timer] of [...resolve]) {
            GLib.source_remove(timer);
            resolve.delete(ripples);
            const id = ripples._touchId;
            if (!id)
                continue;                    // hidden or handed over in the meantime
            const deferT = ripples._liftDeferredAt ?? 0;
            const moved = (ripples._lastMoveAt ?? 0) >= deferT ||
                (this._lastKernelMove?.id === id &&
                    this._lastKernelMove.t >= deferT);
            if (moved) {
                this._dbg(`TouchX: kernel release survived slot=${id} (${reason})`);
                continue;
            }
            this._releaseRipple(ripples);
            this._dbg(`TouchX: kernel release burst-after-defer slot=${id} ` +
                `(${reason})`);
        }
    }

    // The shell's own scroll views grab a touch sequence once a drag starts,
    // so later TOUCH_UPDATE/TOUCH_END bypass the stage's captured-event.
    // Hooking every actor under Main.uiGroup catches the grabbed ones too.
    // While the shell's scroll view has grabbed the touch, no touch events
    // reach the stage; follow the scroll offset instead.
    // Debug: snapshot what actually moves during a grabbed drawer slide.
    _stopTouchWatcher() {
        if (this._mtTimer) {
            GLib.source_remove(this._mtTimer);
            this._mtTimer = null;
        }
        // Flush the calibration we have learned before the watchers go away.
        if (this._calSave) {
            GLib.source_remove(this._calSave);
            this._calSave = null;
        }
        this._persistCal();
        for (const id of this._readRetries?.values() ?? [])
            GLib.source_remove(id);
        this._readRetries = null;
        for (const [, s, c] of this._watchStreams ?? []) {
            try { c?.cancel(); } catch (e) { /* ignore */ }
            try { s.close(null); } catch (e) { /* ignore */ }
        }
        this._watchStreams = [];
        // Nothing is watched any more.  `_readChunk` asks this set before parsing,
        // so clearing it is what ends an async chain whose close() was refused
        // because the read was still in flight.
        this._watchedPaths = new Set();
        // Let 'first event from <node>' be said again after a restart, or it
        // stops meaning anything for the rest of the session.
        this._seenNodes = null;
        // Same for the open-failure gate: without this, a watch that cannot open
        // a node after a restart is silent, and the journal reads as a healthy
        // watcher with nothing behind it.
        this._openErrLogged = false;
        this._kernelPos = new Map();
        this._mtNodes = new Set();
        this._kernelFingers = 0;
        this._liveSlots = new Set();
        this._slotLiftAt = new Map();
        // The feed reference belongs to the watch that is ending: comparing the
        // next watch's raw values against a sample from a different stream would
        // judge a new contact as "nothing learned".
        this._lastFeed = null;
    }

    // Force-hide a dot whose TOUCH_END never arrives.  One source per touch:
    // an incoming update only pushes the deadline (in monotonic microseconds),
    // it never removes and creates a timer - the old shape did that once per
    // TOUCH_UPDATE, tens of times a second.
    _armWatchdog(touchId) {
        let info = this._touchInfo.get(touchId);
        if (!info) {
            // A touch we are only now noticing cannot be a long-press.
            info = { t0: GLib.get_monotonic_time(), x0: 0, y0: 0, moved: true };
            this._touchInfo.set(touchId, info);
        }
        const now = GLib.get_monotonic_time();
        info.deadline = now + WATCHDOG_MS * 1000;
        // Every caller has just moved this dot (show, stage update, kernel
        // route), so this doubles as the per-dot "still being driven" stamp
        // the tick needs to tell a paused finger from a leftover dot
        // (see DOT_IDLE_MS).
        info.lastMoveAt = now;
        if (!this._active.has(touchId))
            this._scheduleWatchdog(touchId, WATCHDOG_MS);
    }

    // ms, never the microsecond differences of monotonic time
    _scheduleWatchdog(touchId, ms) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            Math.max(16, Math.round(ms)), () => this._watchdogTick(touchId));
        this._active.set(touchId, id);
    }

    _watchdogTick(touchId) {
        this._active.delete(touchId);
        const info = this._touchInfo.get(touchId);
        if (!info)
            return GLib.SOURCE_REMOVE;

        const now = GLib.get_monotonic_time();
        if (info.deadline > now) {
            // The finger is still moving; wait out the rest of the window.
            this._scheduleWatchdog(touchId, (info.deadline - now) / 1000);
            return GLib.SOURCE_REMOVE;
        }

        // A finger being down somewhere is not evidence that THIS dot's
        // contact is still on the glass.  Ask the kernel about the slot this
        // dot holds: while that slot is reported, the dot really is a finger
        // still down (a paused one, or a grabbed view that delivers no
        // TOUCH_UPDATE), so hold it for as long as the kernel claims it.
        //
        // The count was the rule until B38 and it held dots that had no
        // contact at all: a TOUCH_BEGIN that arrives after its own slot
        // lifted (this panel emits the stage event late, 18 times in a 240 s
        // drawer session) created a dot nobody could move, and every finger
        // elsewhere kept it visible for the full 2 s - 2.87 s once (
        // show slot=4, that slot's TRACKING_ID gone just before).  Such a
        // dot is also a fallback candidate, so it stole the live finger's
        // coordinates and inflated the `others` count that decides whether a
        // release is ambiguous.
        //
        // B38-a capped the hold at DOT_IDLE_MS, and that retired a cursor that
        // was still under a finger: a resting contact sends no X/Y at all on
        // this panel, so a press held past 2 s looked idle.  Measured
        // `watchdog abandon (idle=2002ms, slot live)` repeatedly,
        // each one followed by `kernel release slot=N
        // hidden=false` - the press ended with no burst at all.  HOLD_MAX_MS is
        // the ceiling now, and it is only there for a tracking-id event the
        // reader never saw.
        const idle = now - (info.lastMoveAt ?? info.t0);

        // A lift decision for this dot is still queued.  The defer exists to
        // ask whether a coordinate arrives for it, and retiring the dot here
        // cancels that question - `_releaseRipple` clears the pending timer -
        // so the release burst would never paint.  Measured: `kernel release
        // deferred slot=0 others=1 live=1` 73 ms before
        // `watchdog abandon (idle=500ms, slot lifted)` ->
        // `hide slot=0 (silent)`, repeatedly:
        // the finger stopped moving, lifted while another was still down, and
        // its dot disappeared without a ring.  Hold until the decision answers.
        const pending = this._pendingLiftFor(touchId);
        if (pending) {
            this._dbg(`TouchX: watchdog held (lift pending) slot=${touchId} ` +
                `idle=${Math.round(idle / 1000)}ms ` +
                `resolveIn=${Math.round(((pending._liftResolveUntil ?? 0) - now) / 1000)}ms`);
            info.deadline = now + WATCHDOG_MS * 1000;
            this._scheduleWatchdog(touchId, WATCHDOG_MS);
            return GLib.SOURCE_REMOVE;
        }

        const ownLive = this._liveSlotHas(touchId);
        if (ownLive && idle < HOLD_MAX_MS * 1000) {
            info.holds = (info.holds ?? 0) + 1;
            this._dbg(`TouchX: watchdog held (slot live) slot=${touchId} ` +
                `hold=${info.holds} idle=${Math.round(idle / 1000)}ms ` +
                `fingers=${this._kernelFingers}`);
            info.deadline = now + WATCHDOG_MS * 1000;
            this._scheduleWatchdog(touchId, WATCHDOG_MS);
            return GLib.SOURCE_REMOVE;
        }

        // Hide without a burst whenever the kernel has an opinion about this
        // slot: it still claims the contact (a resting finger whose release
        // never arrives), or it has named this slot as lifted and the dot is
        // one that was born after the contact left the glass.  Neither is a
        // release the user can see, and bursting paints a ring where no finger
        // was.  A lift a slot-reporting kernel announces goes through
        // _onKernelRelease and bursts there; this tick only cleans up what that
        // path missed.  A kernel that never names contacts keeps the old
        // give-up: its dot is a release the stage never reported, and bursts.
        const abandoned = ownLive || (this._slotAware ?? false);
        if (abandoned) {
            // Reaching this while the slot is still live means the hold ran
            // past HOLD_MAX_MS: the kernel claims a contact that never sent a
            // tracking-id event again, which is a stuck slot, not a finger.
            this._dbg(`TouchX: watchdog abandon (idle=${Math.round(idle / 1000)}ms, ` +
                `${ownLive ? 'slot live past hold limit' : 'slot lifted'}) slot=${touchId}`);
        } else {
            this._dbg(`TouchX: watchdog give-up slot=${touchId}`);
        }

        // Might still be held down (menu grab swallows the release): one more
        // window before treating it as a released long-press.  Only for a
        // give-up, where the kernel says nothing is down but this dot was
        // stationary - in the abandon case the kernel has named this slot as
        // lifted, so there is nothing to wait for.
        const longPress = !abandoned && !info.moved &&
            (now - info.t0) >= LONG_PRESS_MS * 1000;
        if (longPress && !info.rearmed) {
            this._dbg(`TouchX: watchdog grace slot=${touchId}`);
            info.rearmed = true;
            info.deadline = now + WATCHDOG_MS * 1000;
            this._scheduleWatchdog(touchId, WATCHDOG_MS);
            return GLib.SOURCE_REMOVE;
        }

        // An abandoned dot is not a lift anyone saw: the kernel either named
        // this slot as lifted (and _onKernelRelease already burst the dot it
        // matched, so this one is a leftover nobody named) or never cleared it
        // at all.  Neither paints a ring.  A give-up - a kernel that never
        // names contacts - is a release the stage failed to report, and bursts.
        this._dbg(`TouchX: watchdog hide slot=${touchId}`);
        this._hideRipple(touchId, !abandoned);
        return GLib.SOURCE_REMOVE;
    }

    _disarmWatchdog(touchId) {
        const id = this._active.get(touchId);
        if (id !== undefined) {
            GLib.source_remove(id);
            this._active.delete(touchId);
        }
    }

    // The ripple machinery has to come down the same way whether the setting
    // was turned off or the extension is disabled: two hand-copies drifted in
    // ordering, and anything added to one side missed the other.
    _teardownRipple() {
        this._watchOk = false;
        this._stopTouchWatcher();
        for (const id of this._active.values())
            GLib.source_remove(id);
        this._active.clear();
        this._touchInfo.clear();
        // The dots are destroyed below, so every decision still queued has to
        // go with them: a surviving timer runs `_releaseRipple` (or
        // `remove_all_transitions`) on a destroyed actor, and reports a burst
        // or a cancellation for a dot the journal never hid.  disable() used to
        // do this itself and the ripple=false toggle path - which only calls
        // _teardownRipple - left both timers running.
        this._clearPendingDecisions();

        if (this._touchId) {
            global.stage.disconnect(this._touchId);
            this._touchId = null;
        }
        if (this._rippList) {
            for (const ripples of this._rippList)
                ripples?.destroy();
            this._rippList = null;
        }
        // The journal has to say the watch went down.  `_stateNote` prints only on
        // change and nothing else ran at this moment, so an OFF window used to have
        // no boundary at all (no `state watch=off` line during either
        // toggle) - which is exactly what let the R16 stream leak read as "the
        // watcher is fine".
        this._stateNote();
    }

    // Cancel every queued touch decision: lift resolutions, parked churns, and
    // the stage-close records they read.  Called when the machinery comes down,
    // so no timer can outlive the dots it refers to, and no close recorded in a
    // gone session can classify the next touch as a re-tap.  One place, because
    // the two teardown paths (ripple=false, disable) drifted apart before.
    _clearPendingDecisions() {
        for (const id of this._liftResolve?.values() ?? [])
            GLib.source_remove(id);
        this._liftResolve = null;
        for (const p of this._churnPending?.values() ?? [])
            GLib.source_remove(p.timer);
        this._churnPending = null;
        this._stageClosed = null;
        this._lastShow = null;
        this._lastKernelMove = null;
        this._lastClutterClose = null;
    }

    // Hide any visible dot that has no active touch (leftover from a
    // previous bug or a missed TOUCH_END).
    _clearStaleDots() {
        const now = GLib.get_monotonic_time();
        for (const ripples of this._rippList) {
            // A dot with no owner is a contact this panel closed without
            // naming, so its ring 1 is parked somewhere nobody is touching.
            // Except while it is bursting: that ring 1 is the release of a
            // finger that really left, and switching it off mid-fade is the
            // "the next tap cuts the previous release" symptom (measured:
            // measured: dozens of bursts cut, median 365 ms into the
            // 664 ms burst).
            if (!ripples._touchId && ripples._ripple1.visible &&
                (ripples._burstUntil ?? 0) <= now) {
                ripples._ripple1.remove_all_transitions();
                ripples._ripple1.visible = false;
            }
        }
    }

    _styleRipple(){

        if (!this._rippList)
            return;

        this._rtime = this._settings.get_int('time');
        const radius = this._settings.get_int('radius');
        const bgcolor = this._settings.get_strv('bgcolor');
        const bgred = parseInt(parseFloat(bgcolor[0]) * 255);
        const bggreen = parseInt(parseFloat(bgcolor[1]) * 255);
        const bgblue = parseInt(parseFloat(bgcolor[2]) * 255);

        let ripStyle = ` width: ${radius+2}px; height: ${radius+2}px; 
            background-color: rgba(${bgred},${bggreen},${bgblue},0.5); 
            box-shadow: 0 0 2px 2px rgba(${bgred},${bggreen},${bgblue},0.15); 
            border-radius: ${radius+2}px ${radius+2}px ${radius+2}px ${radius+2}px; `;

        for (const ripples of this._rippList) {
            ripples._ripple1.style = ripStyle;
            ripples._ripple2.style = ripStyle;
            ripples._ripple3.style = ripStyle;
        }

    }

    _setRipple() {
        const rippleOn = this._settings.get_boolean('ripple');
        if (rippleOn) {
            if (!this._rippList) {
                this._rippList = [];
                for (let i=0; i<12; i++) {
                    const ripples = new Ripples.Ripples(0.5, 0.5, 'touch-x-ripples');
                    // The shell's Ripples class has no owner field, so an unused
                    // pooled dot starts with _touchId undefined.  Every "is this
                    // dot owned?" test below says `!== null`, which undefined
                    // passes: _kernelDot took it as a candidate, its _x/_y being
                    // undefined made every distance NaN so the comparison was
                    // always false and the first free dot won, and _hideRipple
                    // (undefined) - the watchdog's key for exactly such a dot -
                    // burst it.  A free dot now says so explicitly.
                    ripples._touchId = null;
                    ripples._x = 0;
                    ripples._y = 0;
                    ripples.addTo(Main.uiGroup);
                    this._rippList.push(ripples);
                }

            }
            this._styleRipple();

            if (!this._touchId) {
                this._touchId = global.stage.connect('captured-event::touch', (actor, event) => {
                    let [x, y] = event.get_coords();
                    let touchId = event.get_event_sequence().get_slot().toString();

                    const t = event.type();
                    if (t === Clutter.EventType.MOTION)
                        this._dbg(`TouchX: motion ${x},${y}`);
                    else
                        this._dbg(`TouchX: ${TOUCH_EVENT_NAMES[t] ?? 'ev' + t} ` +
                            `slot=${touchId} ${x},${y}`);

                    if (event.type() == Clutter.EventType.TOUCH_BEGIN) {
                        this._show('touch', x, y, touchId);
                    } else if (event.type() == Clutter.EventType.TOUCH_UPDATE) {
                        this._updateRipplePosition(x, y, touchId);
                    } else if (event.type() == Clutter.EventType.TOUCH_END ||
                               event.type() == Clutter.EventType.TOUCH_CANCEL) {
                        // The close is a fact in its own right: it arrives even
                        // when the kernel already gave the dot up, and that is
                        // the only thing that tells a quick re-tap apart from a
                        // re-registration (see _noteStageClose / _churnRelease).
                        this._noteStageClose(touchId);
                        this._hideRipple(touchId);
                    }

                    return Clutter.EVENT_PROPAGATE;
                });

            }

            this._watchOk = this._startTouchWatcher();

        }
        else {
            this._teardownRipple();
        }

    }

    enable(){

        this._settings = this.getSettings();
        // Keep the ids: without a disconnect in disable() every enable cycle
        // added another handler, so _setRipple (and _startTouchWatcher) ran
        // again for one setting change.
        this._signalIds = [
            [this._settings, this._settings.connect(`changed::ripple`,
                () => this._setRipple())],
            [this._settings, this._settings.connect(`changed::radius`,
                () => this._styleRipple())],
            [this._settings, this._settings.connect(`changed::bgcolor`,
                () => this._styleRipple())],
            [this._settings, this._settings.connect(`changed::time`,
                () => this._styleRipple())],
            [this._settings, this._settings.connect(`changed::oskbtn`,
                () => this._setOsk())],
            // A new arrangement invalidates both the cached fingerprint and
            // any map fitted under the old one.
            [Main.layoutManager, Main.layoutManager.connect('monitors-changed',
                () => { this._sig = null; })],
        ];

        this._setRipple();
        this._setOsk();
        // Report what the session actually got: watch state, learned maps,
        // sample count.  This line is also proof that a new build really
        // loaded after a re-login.
        this._stateNote();
        this._evRouteNote();

    }


    disable() {

        this._teardownRipple();

        /* this._removePanelOSK():
        * - disconnect oskBtn, set oskBtnId null
        * - destroy oskBtn, set null
        * - restore seat.get_touch_mode, set _restoreToucMode null
        * - set this._seat, this._icon to null
        * - set this._oskEnabledIcon, this._oskDisabledIcon to null
        */
        this._removePanelOSK();

        for (const [obj, id] of this._signalIds ?? []) {
            try { obj.disconnect(id); } catch (e) { /* ignore */ }
        }
        this._signalIds = null;
        this._sig = null;

        // The dots, the watchdog and every queued decision go away inside
        // _teardownRipple(): a deferred release must not burst into a disabled
        // session, and a deferred ring must not be kept or cancelled by a timer
        // that outlives it.  Same path as the ripple=false toggle, so the two
        // end in the same state.

        this._settings = null;
        this._rtime = null;
    }

}
