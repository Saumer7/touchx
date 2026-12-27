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
// A touch held this long without moving is treated as a long-press (menu
// grab): its dot gets one extra WATCHDOG_MS window before being hidden,
// because the shell may swallow its TOUCH_END until the menu closes.  The
// release burst itself is the same for every kind of touch.
// Length of the release burst in units of `settings.time`: ring 1 runs
// 0 + 60, ring 2 2 + 70, ring 3 3 + 80, so ring 3 is the last to finish at
// 83.  With time=8 that is 664 ms.  While any ring is still animating the dot
// must not be handed to a new touch (`_showDot` kills ring 1's transitions) and
// must not be swept (`_clearStaleDots` hides an unowned ring 1 mid-fade).
const BURST_MS = 83;
// Release default: quiet.  The per-event trace costs thousands of journal
// lines per session; set true (and re-login) to get it back:
//   journalctl --user -g 'TouchX' -b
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
// How long a deferred multi-finger release waits for evidence (a kernel
// move proves the dot's finger is still down) before it must decide.
// This panel re-registers a contact it never lifted: `ABS_MT_TRACKING_ID=-1`
// for a slot, then a *new* tracking id on that same slot within ~1 s
// (measured on this panel: hundreds of such transitions, median gap about 300 ms).  Clutter
// follows with a TOUCH_BEGIN for the new id and never sends a TOUCH_END for the
// old one, so the release that looked real was not a release: the finger stayed
// down and kept sliding.  The ring painted for it fades where a finger still
// is - the cursor read as a tap while sliding - and the real release
// then only fires when the whole glass empties, seconds late.
// How far a re-registered contact has to be for its release ring to be judged a
// genuine re-tap instead of a churn (see _resolveChurn).  Inside a modal grab the
// stage never closes the id, so distance is the only evidence left, and this is
// where it splits on this panel: measured cycles were 0-60 px
// for 18 of them (same finger, reported again) and >=190 px for the other 8 (new
// tap elsewhere), with nothing between 60 and 80 px.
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
// How long a dot the kernel *still names* is held without movement.  This is
// not the same question as above: the kernel says the contact is on the glass,
// so nothing here proves it lifted and the dot must stay until the tracking-id
// event arrives, however long the finger rests.  Bounded only so that a
// tracking-id event the reader never saw cannot park a cursor forever.
// Verbose logs are cheap but not free: sample them.
const CAL_PROGRESS_STEP = 8;
// How often the calibration feed says it is still learning (see _calFeedNote):
// one line per this many samples of a node, so a long slide cannot bury it.
const CAL_FEED_STEP = 8;

// Calibration sample budget.
const CAL_MAX = 240;           // total samples kept (newest win)
const CAL_PER_NODE = 40;       // per node and per layout
const CAL_STALE_KEEP = 40;     // per node, for layouts no longer active
const CAL_SAVE_MS = 5000;      // coalesce calibration writes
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
