# CNCAM internals

How the thing works inside: what each part does, and why it does it that way
rather than the obvious way. This is the reference for working *on* CNCAM.

For what it is and how to run it, see the [README](../README.md). For what was
originally intended, see [PLAN.md](../PLAN.md).

## Current status

Working pipeline (Phase 0 + Phase 1):

**Import** STEP/IGES (occt WASM worker, B-rep face grouping kept), STL, OBJ —
and DXF, which is not a solid and does not pretend to be one. A DXF comes in as
a *drawing*: polylines with their bulge arcs, circles, arcs, ellipses and real
B-splines (evaluated, not approximated by their control polygon), placed on the
billet by an origin, an offset, a rotation, a scale and a mirror. An engraving
pass drives straight down it, which is the only way to cut a logo, a part number
or a fold line — none of them are features of the part.

**A machine, not a post.** A post says how a move is *spelled*; a machine says
how far the table goes, how fast a rapid really is, what the spindle will turn
and how long a tool change takes. All four change what the app tells you: the
cycle-time estimate is measured with the machine's own rapid rate, its
acceleration (see *One clock*) and its tool-change time, and a program that will
not fit the envelope, or that asks for
more rpm than the spindle has, says so in the setup panel before it is posted
rather than as a soft-limit alarm halfway through. Machines are editable records
in the project, with the posts as presets to build one from.

**Mill or lathe**, as a tab at the top of the window. Not a G-code flavour: a
lathe has its own operations, its own coordinates and a part that is a profile
rather than a solid, so the whole app switches with it — the strategies on
offer, the setups listed, the cutters in the library, the program that gets
posted. A project may hold both, because a shaft that is turned and then has a
flat milled on it is one part and two jobs, and switching machines hides
nothing: the other machine's work is there when you switch back.

**Tool library** — presets by cutter family (flat / ball / bull / drill /
spot & centre drill / chamfer & V bit / face mill / tap / thread mill / turning
insert / boring bar / parting & grooving blade / threading tool) with starting
feeds and speeds, multi-select add, search, and JSON import/export. The library
is a grid of cards rather than a list of rows, because a tool is found by its
shape and a row gives the shape the least room on screen.

Cutters live in **catalogues**: named drawers rather than one long list, because
a shop does not have "my tools", it has what is in the mill's carousel, what is
in the lathe's turret, and a box of specials. Two catalogues are built in —
*Metric workshop* (the default) and *Imperial / inch*, which is an example of
what a second one looks like and is there to be copied. Neither can be edited,
but **Duplicate to mine** makes an editable copy, which is how a shop's own
drawer gets built without typing forty cutters in from nothing. Your own
catalogues live in the browser, and any catalogue — built-in or yours — can be
written to a JSON file and read back. The file format is the same one a project's
tool list exports to (`{ version, name?, tools }`), so a catalogue imports into a
project as tools and a project's tools import as a catalogue.

A **spot drill** is its own family rather than a stubby drill: it is spun three
times as fast at a fraction of the chip load, it is short on purpose, and its
diameter is not the hole's. A **tap** and a **thread mill** are shaped by their
pitch — the lead taper on one, the tooth form on the other — and on a tap the
pitch *is* the feed, because one turn advances it one pitch.

Every cutter is **drawn** — to scale, from its own numbers. A milling cutter gets
its shank, a gradient across the diameter because a cylinder has a lit side, and
flutes, because that is the difference between a tool and a rod.

A lathe tool is **not** drawn that way, because it is not that kind of object: it
does not spin, it has no flutes, and it is not a solid of revolution. Turning
tools are drawn from their real ISO insert geometry — the shape letter, the
inscribed circle and the nose radius, which are the three parts of a designation
like `TNMG160408` that are geometry. A T, a W and a C come out as a triangle, a
trigon and an 80° rhombus, which is how they are told apart on the shelf. Typing
the code fills the fields in. See `src/engine/insert.js`.

**Tools come from a wizard**, not from a blank form — and go back into it. Pick
the shape first: it decides which of the remaining questions exist, so a turning
insert is never asked how many flutes it has and a boring bar is asked the
smallest hole it fits down. Speeds and feeds are computed from the family and the
diameter as you type, calibrated against the hand-tuned presets, because a Ø1
cutter and a Ø20 cutter want spindle speeds two orders of magnitude apart.
**Edit in the builder…** on an existing cutter opens the same dialog on it, with
everything already decided about it left alone — a speed somebody measured is
worth more than any formula, so only a change of *family* re-derives one.

Alongside the fields, the two numbers the speeds are actually judged by:
**surface speed and chip load**. RPM and mm/min are what the control wants and
neither says whether the cut is sane — 10000rpm is fast for a Ø20 and slow for a
Ø1 — while `188 m/min, 0.03mm per tooth` has the cutter's size in it already.
The same panel names what will not work: a corner radius bigger than the cutter,
a bar that cannot enter its own minimum bore, a plunge feed above the cutting
feed. Those checks live with the tool rather than with the dialog, so the
properties panel makes them too; a test asserts that none of the presets trips
one, because a warning that fires on sane tools is a warning nobody reads.

**Setup** — raw stock as an auto box with margins, an explicit box, round bar, or
**hollow bar**, which is what most turned parts over about 40mm actually come out
of; plus **orientation**: how the part is fixtured (rotation, with presets for
the usual flips) and which corner of the stock the controller calls zero.
Everything downstream works in that frame, so the viewport, the toolpaths and
the G-code all agree, and the setup's work offset (G54…G59) is posted.

A lathe setup arrives holding **bar**, sized to the part it will be cut from:
the swung diameter plus a millimetre, a millimetre proud of the free end so
there is something to face, and a chucking allowance behind it so there is
something to hold. Nobody cuts a part out of a bar its own length, and a setup
that starts that way is five operations all warning that the chuck is in the
way. **Fit to part** buttons under the diameter offer the exact size, a light
skim, and the next standard bar size up.

A *milling* setup that is given round stock gets the same treatment with two
differences that follow from where the bar is held. The lathe measures the swing
about the spindle, because a chuck puts the part on the axis; a mill centres the
bar on the part and holds it in a vise, so the swing is about the part's own
middle and there is nothing behind it to chuck. Measured about the origin, a
40mm block authored in the corner of the model space came out in a ⌀114 bar and
the clamp sample in one of ⌀1165 — a disc of air for every operation to rough.

**Operations** — twenty-two strategies, grouped by the stage of the job they
belong to. Milling: facing; **Z-level** and **adaptive** roughing; 2D **contour** and
**pocketing**; **drilling** with automatic circular-hole recognition and
**helical boring**; **chamfering** and **engraving**; **3D parallel finishing**
(an exact drop-cutter on the triangles, so ball and bull noses ride real
curved surfaces) and **waterline finishing** (level contours, the complement of
a raster: best where a raster is worst). Settings cover ramp entries,
**lead-in/out** (arc or tangent), climb vs conventional, raster pattern and
angle, finish passes, **holding tabs** for contour, and stock to leave.

Turning, in the order a turned part is actually made: **face the end**; **centre
drill** down the axis; **bore** an existing hole out to the inside profile;
**rough** at a constant depth of cut; **finish** in one pass down the profile
with the insert's nose radius compensated for; **groove** to a width and a
floor diameter; **thread**, single-point, with the depth shared out so every
pass removes the same area of metal rather than the same depth; and **part off**
with pecks.

**Workholding on a lathe is a chuck**, not a clamp with a round footprint. What
a chuck takes away is not a patch of the table but everything past a Z — the
tool comes in from the side, so material in front of the jaws is reachable at
any radius and material behind them at none. Turning passes stop at the jaws and
say so, rather than being generated as asked and found out at the machine.
Gripping a bore instead of an outside diameter inverts that: the outside is
clear and the bore is blocked.

**The chuck is part of the machine.** A lathe has its chuck the way it has its
spindle, so the machine record carries one (`machine.chuck`: name, jaws, how it
grips, body diameter and length, jaw width, the most the jaws stand out; `null`
for a machine that holds work some other way) and a setup made on that machine
starts with a chuck fixture made from it, fitted to the bar. It is an ordinary
fixture marked `fromMachine`, so every consumer of `setup.fixtures` (the
turning limit, the viewport, the fingerprint that marks paths out of date, the
simulation) reads it as it reads one drawn by hand. What the *chuck* decides
(`MACHINE_CHUCK_KEYS`) follows the machine: editing it in the machine manager
or choosing another lathe rewrites the made-from-machine chucks in one undo step
(`Document.syncMachineChucks`), and never a chuck somebody drew or imported. What
the *job* decides (the diameter it closes on, where along the bar its face sits,
how much of the jaws is in use, which only ever shortens to the machine's) is the
setup's own. A setup made before a part is imported has no stock to set the chuck
on and is left without one; the tree's "Chuck" button makes it once there is,
and comes back whenever a setup has none.

Heights can be typed or **snapped**: the top of the part, the bottom of the
billet, and the two in between are all numbers the app already knows, and
finding them by hand meant reading them off a summary or generating twice to
see whether the pass reached the floor.

**Picking a strategy is a decision, not a dropdown.** A list of names in a select
box is no help with the choice that every other setting hangs off — `clear2d`
and `adaptive` both read as roughing, `parallel3d` and `waterline` both read as
finishing, and the difference in each pair is the whole point. "+ Add operation"
opens a card per strategy, grouped by stage, each with a schematic of the cut it
makes, what it does, when to reach for it and the cutter it expects. The same
picker changes an existing operation's strategy, and the operation panel shows
the current one as a card rather than as an entry in a list. The tree draws the
schematic on every operation row, so a job reads as a sequence of *cuts* rather
than of names somebody typed.

**A new operation arrives able to do its job.** It used to be given whichever
tool was first in the list, which is right once and wrong for everything after
it: a chamfer holding a flat end mill cannot cut at all, and a 3D finishing pass
holding one comes out visibly stepped and says nothing. Each strategy now states
the cutter families it wants, and the first suitable one in the rack is
assigned — biggest for roughing and facing, smallest for finishing and
engraving, never a drill for anything that mills. See `src/engine/tool-match.js`.

**Chamfering.** The pass nobody models and everybody cuts. You give the width of
the flat you want on the edge; the depth falls out of the cutter's point angle,
which is where the arithmetic actually lives — a 0.5mm chamfer is 0.5mm deep
with a 90° mill and 1.87mm deep with a 30° V bit. The tip is held a settable
clearance below the bottom of the chamfer so the flat on the end of the cutter
never rubs the wall underneath, and the axis steps out to match, both of which
fall straight out of the cone geometry (`src/engine/strategies/chamfer.js`).
Which side of a boundary the tool runs is not asked, because it is not a choice:
the outline is chamfered from outside it and a hole from inside it. Top Z is the
*edge being broken*, so one operation breaks one edge plane; a stepped part
wants one per step. Wide chamfers can be taken in several passes, each cutting a
slightly wider chamfer than the last. A chamfer that is already drawn on the part is
cut where it is drawn: the cone is placed off the wall under it, not off what it has
left of the top face, and a width or an angle that is not the drawn one is said so
(`src/engine/edge-breaks.js` reads which edges have one). Where a wall stands on the
line there is no edge, and the pass stops as far short of it as the cone is wide; where
a ledge under the edge is higher than the tip would go, the edge is left and the note
says how much of it.

**Z-level clearing and pocketing cut their levels with the same code**
(`strategies/clear-levels.js` `cutLevels`): each hands over its levels — a depth,
where the tool centre is to go there, where it touches the part — and says where it
may go besides. The ground is the whole of the difference between the two, so
everything below holds for both.

**Each piece of ground is cut once.** The depth is shared out
evenly and every flat of the part the cutter gets over has a level of its own (a
floor smaller than the cutter, such as the ring of a counterbore, is asked for with
the drop cutter: `stock.js` `floorReached`), and a level used to clear all of the
ground it could reach whatever the levels beside it were about to
do: 0.7mm off a whole billet to finish the top of a boss. `clear-plan.js` tells
them apart. As few levels as the stepdown allows are cut whole, chosen for the
least area, and each one between two of those cuts only the ground the level below
leaves standing, after it, as an island entered from its side. Every column still
comes down in steps no deeper than the stepdown and ends at the level it ended at
before, so the surface left is the same one. Where the regions do not nest (rest
machining, where ground opens out on the way down) every level is cut whole, but
patches with nothing to do with one another are told apart first and each is cut
from its top to its floor: the four corners a big cutter leaves in a pocket are
three trips and not three at every level.
Within a level `clear-chain.js` keeps the tool down: a pass waits for the
neighbours that have to go before it and is otherwise taken nearest first, slid
onto at a shallow angle from the pass beside it or stepped onto from the air beside
the billet, and ramped into only where there is no open ground to come down
through. What counts as open is asked of the ground (the billet's outside, what the
level below cleared, what earlier passes and earlier operations cut), and the tool
centre is held out of the part and the clamps for every such move. What *will* be
cut does not count: a level's region says where it goes and not where it has been,
and only the pieces already cut may be flown over low or come down into.

With *Even out the load* on (`evenLoad`, which a new operation has and a saved one
without it does not), the stepdown and stepover are read as the chip they make
rather than as two limits. A shallow level is ringed wider, up to three quarters of
the cutter, with whatever rings that far apart leave between them found and cut
(`rings.js` `spinesOf`); and the rim that is all that stands of the billet below a
part's last step, one bite wide with air beside it and no inside corner in it, is
taken several levels at a time, to two diameters or the length of the flutes
(`clear-plan.js` `thinRims`). A sloping wall is not a rim: its levels are what
follow the slope.

**A slot and a pocket stay in the hole they are making.** A slot round a loop goes
down it continuously, a stepdown a turn at the most and no steeper than the ramp
angle, with one level lap at the bottom (`slot.js` `spiralDown`), and an open one
is ramped into over its first stretch only and left at the end the next depth
starts from. A pocket is cut to its floor, through whatever pockets open below it,
before the tool crosses to the next (`pocket.js`). With finish passes it comes out to
size: the levels cut its floors with nothing left on them, and the passes go round
every wall where it ends — on the pocket's floor, and on each shelf above it. A
zigzag facing pass comes on to the billet and leaves it clear of the edge, and in
between turns round *on* it.

**A spot is as deep as its cone and no deeper than the hole.** A cone as wide as a
shallow recess has its point in the floor of it, so it stops there, or goes on down a
narrower hole under that floor for as far as the point is the narrower of the two
(`holes.js` `coneRoom`).

**Boring.** Drilling gets you a hole the size of the drill. Everything else —
a hole bigger than any drill in the rack, or one that has to be round and on
size rather than roughly where the drill wandered — is milled, and a milled
round hole is a spiral. The cutter never plunges: it enters on the helix, at
whatever pitch you allow, and the path that gets it to depth is the path that
cuts. Holes come from the same recognition drilling uses, so an operation can be
pointed at "every hole this cutter fits inside". Boring from solid steps out
from a first pass that sweeps the centre; tell it what has already been drilled
and it only opens the wall out. The pitch that is set is the first helix's, which
runs in solid; the ones that open the hole out carry a narrower bite and come down
further in a turn for the same chip (`bore.js` `pitchFor`), up to the cutter's
width and a 5° helix.

A slice cannot tell a hole from a recess in the *underside*, which is just as
round. Recognition therefore asks how high the part comes inside each circle, and
leaves out the ones it stands over (they need the part turned over) and the ones
with a boss standing in them (they need a pocket), saying which. Before it did, the
recess under a hub was bored from above, through the hub.

**Engraving.** Every other milling strategy offsets the path by the cutter's
radius, because every other strategy is cutting a surface the part keeps.
Engraving is not — the line *is* the feature, and any compensation puts the mark
in the wrong place. With a V bit the depth is also the width, and machinists
think in the width they want to see, so the operation takes either: a depth, or
a line width it converts through the cutter's own point angle.

On a model, the mark follows the surface: the cutter is dropped onto the part at
each sample along the line, and a sample it cannot rest on the surface at - past
the edge of the part, or held up by the top of a wall it runs beside - is a gap.
A gap shorter than the cutter is carried across at the height of the mark either
side, which is what keeps a circle drawn on the rim of a boss one stroke instead
of forty; it is only carried across where the tool can go lower than that at every
point along it, so a line that grazes the corner of a step breaks there rather
than dragging the flank of the cutter through the wall. The samples between the
points the drawing has are thinned against the straight move that would replace
them, not against their neighbours: a gentle curve is a few thousandths off its
neighbours everywhere, and dropping all of them is a chord.

**Lathe turning.** A setup is milled or turned, and a turned one machines a
*profile* rather than a solid: the largest radius at each point along the
spindle axis, taken as the envelope of the part so a hex bar or a part with a
flat on it still turns to the shape that contains it. The outside takes four
operations — face the end, rough down to the profile at a constant depth of cut, one
finishing pass offset by the insert's nose radius, and part off with pecks. The
**Lathe post** writes `G18 G7`: X words are **diameters**.

That last point is the whole design. Everything inside CNCAM holds X as a
radius, because that is what the geometry is; exactly one function doubles it,
in `src/post/lathe.js`, and a test asserts that every X word in a lathe program
is twice a radius the toolpath actually visits and that the milling posts are
untouched. Get that boundary wrong in either direction and the part comes out at
half or twice its size with no other symptom.

Nose compensation is the other one worth naming: an insert touches the work on
its nose, not at the point the drawing calls the tip, so a finishing pass driven
straight down the profile cuts every face a nose radius short and every diameter
a nose radius deep. The profile is offset along its own normal before the pass
is emitted, and the operation says which of the two it did.

**Boring** is the same two jobs from the inside: passes parallel to the axis at one
radius each, and then one along the bore's own wall with the nose offset inward
(`cutAlongBore`). The passes alone leave the allowance on a straight wall and a
staircase in a taper or a corner radius, and for a long time they were all there was:
every bore came out 0.2 mm under size with no other operation that goes inside a hole.
A through bore runs its nose out past the far face, where the drill ahead of it went
far enough to let it, and says how much deeper the drill has to go where it did not.

**A groove whose sides are not square** is the part's own shape and is cut to it
(`bitesDownTheSides` in `strategies/turning.js`). How deep the blade gets, centred on
each Z, is the highest of the part under its width. Plunges go where the most is still
standing until no more than a stair is left, the deepest first and each with one side in
the slot before it; then the blade goes down each side once, along that same curve. A
floor deeper than anything the part has there is a groove that is not in the model, and
is cut square, as typed. Every plunge starts from the metal that is over it
(`metalOver`): the bar where nothing ahead has turned the outside, or as far out as a
roughing could get behind the widest thing it passed.

Material simulation is not the milling one with different words either: a Z-up
height grid cannot describe a spinning bar. A turned part is a *radius for every
Z*, because every angle sees the same tool, so it gets its own model — an outer
radius and a bore, in the same event log and the same timeline. A drill in it has its
point: a hole is full size only behind that, and a bar sent in as deep as the drill's
tip is cutting solid for the last third of a diameter.

**Which outline a contour follows.** The silhouette at a depth is the shadow of
everything *above* it, so on any part whose footprint is not constant the
outline changes every level — on the sample clamp the top pass is a 29×29 loop
and the bottom one 78×80. Following those has the cutter carving a groove
through the middle of the billet for the first passes and only reaching the
outside at the bottom: a clearing pass wearing a contour's name, and it reads
exactly like "it wants to machine everything". So the outline is a choice, and
the default is the one people mean — **one outline, the shadow of the whole
part**, cut at every level, which is a slot down the outside that never enters
the part's footprint at any depth. Per-depth profiles are still there for a
stepped prismatic part, where each level really is a different outline.

**Cutting a part out.** Contour also asks which profiles it should follow and
which side of them to run: by default the *outer* profile only, which is what
"cut this part out" means. Following every profile is still there, but it is a
choice — it used to be the only behaviour, so a cut-out also sent the cutter
down every bore on the part. Tool side (outside / inside / on) decides whether
the pass leaves the profile standing, opens it up, or drives straight down it.

**A wall that has been roughed is not a slot.** A contour steps down half a
diameter at a time because an outline in a billet is cut full width. After an
adaptive or Z-level rough there is a skin of 0.3 mm on the wall and air beside
it, and seven laps with a ramp between each spent up to two thirds of their
length cutting nothing. So with *Deep laps after roughing* on, which a new
contour has, `contour.js` `roughedSkin` asks whether the rough can have left
anything but its allowance — it went from this Top Z to this Bottom Z, and its
cutter fitted, and was let go by the clamps and the regions it had, everywhere this
one goes — and `skinLaps` takes the wall in as few laps as the flutes, two diameters, and a
quarter of the load of an unroughed pass allow, from as high as the wall itself
stands. An inside corner meets the skin of the wall ahead square on, so a loop
with one goes no deeper than makes that as heavy as the slot. Each lap comes down
in the clear ground beside the wall and arcs in; there is nothing to ramp
through. On the four sample parts: 4.16 → 0.95, 2.37 → 0.84, 5.48 → 1.35 and
4.04 → 1.40 minutes, for the same metal. A contour that knows of no rough ahead of
it is the program it always was, to the byte.

**Where a waterline's loops are.** Along the line where the cutter itself would
stand exactly that high on the triangles (`geom/level-contours.js`): marching
squares over a grid of exact drop-cutter heights says which loops there are, and
every place one crosses a grid line is closed in on by asking the drop cutter
again. It was a silhouette offset crossed with a raster drop cutter, and a raster
errs high by a cell times the slope: the 27° face of the slope sample came out 0.05
to 0.07 mm proud, at any stepdown. It is 0.007 now, which is the cusp. Down a wall
the line is in the same place at every level, so the last answer still brackets the
next and nothing is asked; that is most of a part and most of the time.

**Which heights a waterline cuts at.** One even stepdown is five times too fine for a
wall, where 0.25 mm leaves 0.003 of cusp, or too coarse for a slope. So the *cusp* is
the setting (`cuspHeight`) and the stepdown a limit. `planLevels` puts a full lap at
each floor and shares the depth between two of them out in the number of laps that
suits the slopes there are; between those it halves the step for the ground that needs
it, and `stretches` cuts the halves only along that ground. What a stretch needs is
judged by how far the *touch* moves from one pass to the next, not by the slope the
cutter is held at: over the sharp top edge of a wall a ball goes through every slope
there is and touches nothing but the edge. Counting those as slopes made four fifths of
the clamp part's program air. Ground under 10° gets 0.25 mm steps and no better: that
is a raster's. After a rough, minutes and median mm left on the ground it finishes:

| | step-plate | hole-plate | slope | clamp1 |
|---|---|---|---|---|
| ball ⌀6, before | 40.7 | 30.3 | 48.4, 0.073 | 26.9 |
| ball ⌀6, now | 11.5 | 7.3 | 32.1, 0.007 | 9.9 |
| bull ⌀8, before | 42.7 | 31.8 | 56.4, 0.078 | 31.1 |
| bull ⌀8, now | 9.1 | 6.1 | 47.1, 0.004 | 11.3 |

A lap a sixth of the diameter deep is light because the roughing left a skin there. So
`standingBeside` stands the roughing cutter against the wall at the same place: where it
did not fit, or left stairs, the laps are held to 0.05 of the diameter, and the heaviest
stretches of the four parts are as long as they were and no heavier. With nothing roughed
at all that is everywhere, and no rapid goes below the top of the billet. A pass without a
`cuspHeight` — any project saved before there was one — is stepped evenly, as it was.

**In what order.** The keepout only grows on the way down, so which ring is under
which is a question of nesting and not of whose middle is nearest (`columnsOf`). A
column runs from where a feature begins to where it ends, runs into another or comes
apart, and what comes of that waits until the columns above it are cut. Within one the
tool stays down: along the surface on a slope, by a short ramp along the wall where
there is none, and every such step is asked of the exact drop cutter first. A ring that
a clamp cuts open ends at the edge of it, as the next one does, so the step there goes
along that edge (`wayRound`) and not up over the clamp, once more at every level.
Where metal still stands beside the wall a lead would be a cut through it, so the ring
goes without, and the program says how many did.

**Holding tabs.** Tab width is the width of the bridge left standing in the
part. The cutter lifts over that plus its own diameter, because a round cutter
removes material for a radius either side of its centre — lifting over exactly
the tab width leaves `width − diameter` of material, and nothing at all for any
tab narrower than the tool. A 3mm tab with a 6mm cutter was 3mm in the settings
and 0mm in the part.

Each tab is a flat-topped bridge: the tool steps vertically up at the near edge,
runs level across, and steps down at the far edge. Emitting one point per
boundary instead made the tool climb diagonally across the whole tab, leaving a
wedge that reached full height at a single point. Tabs are placed between entry
points rather than on them, are left standing by every pass that would cut
through them (so a tab taller than one stepdown still holds), and their top is
one plane above the profile floor rather than a height above whichever pass is
running. The Tabs panel reports the holding area and how far the tool lifts.

**The stepdown holds all the way down.** A depth pass only removes what the
level above it left, so the tool rapids to just above that level — the *entry
gap* — and feeds one stepdown. Entering from a fixed plane turned the last pass
of a 30mm profile into a single 32mm plunge: the stepdown honoured by the
cutting levels and thrown away by the entry.

A new operation is created *for its strategy*: "+ Add operation" asks which one,
and the parameters that arrive with it suit that cut. Heights come from the
stock and the model — a facing pass reaches the top of the part, not the bottom
of it — and the stepping comes from what the strategy is for and how big the
cutter is: a roughing stepdown is a fraction of the diameter, adaptive takes a
deep pass with a light radial bite, and a finishing stepover is a cusp height
rather than a fraction of the tool. Changing the strategy afterwards brings the
new strategy's stepping with it and leaves the heights, tool and feeds alone.
Operations can be duplicated and reordered (order is machining order).

**Adaptive clearing.** The trade is a narrow bite taken deep, so the pass is
arranged to be deep wherever it can be (`strategies/adaptive-plan.js`). The
billet is taken in slabs of up to one stepdown, and a slab is cut *from its floor
up*: the deep ground first, straight from the top, then the shelves and slopes
over it, each level cutting only the ground the ones under it could not reach.
Working from the top down, a level for every flat face was a pass over the whole
billet at a narrow bite and a millimetre deep, over ground the next level cut
again — 9.4m of a 23m program on the step plate. Which levels are floors is
chosen by what the path then comes to. Where a level is shallower than the
stepdown its bite is widened to keep depth times bite, the area of the chip,
where the operation set it, up to `widestBite`; and where a bite is narrow enough
to thin the chip the feed is raised until it is as thick as the table says
(`chipThinning`), on ordinary cuts only.

A level is peeled by a front that starts from open ground and moves a bite at a
time (`strategies/adaptive-wave.js`). Each ring is grown from the last one after
that was cut off at the walls, so it goes round a corner and never appears on the
far side of a wall, which offsets of the billet's outline did. Between passes the
tool stays down: a short step is fed, and a longer one is a rapid half a
millimetre over the floor, round whatever stands in the way, as long as that is
quicker than climbing out. Such a rapid is only made over cells that were swept
*whole* (`ClearingMap.clearAt`): a cusp thinner than a cell is not in the raster
of cell centres, and a rapid went through one 11mm tall.

What a pass would take is worked out before it is cut, by cutting it in the raster
and putting it back (`ClearingMap.trial`). The step onto a ring, the wedge a ring
ends in at a wall and a tight bend are over the load for a millimetre or three,
and in a deep slab that was full width at 12mm deep. Such a stretch is taken in a
few level passes from the open floor behind it, and what is over by less is fed
slower by as much (`LevelCutter.follow`).

Ground no front reaches is walled off and has to be opened from above, and the way
down is always round or along something: no cutter is sent straight down into solid
because a path is short. A wide place is opened by a small helix in the middle and
peeled outward. A place with no more room than the cutter is wide is cut by going
down round its edge, each turn a slot as deep as the turn comes down and no deeper
than half the cutter; and so is a ring round an island, which is then peeled inward in
whole turns (`edgeFirst`). Peeled from the middle those were arcs from wall to wall
with a way back after each: a 16mm groove took a ⌀12 four minutes instead of one, and
a hole less than a few cells of the raster wider than the cutter was not opened at
all. A wide ring is only done so while the slot is shallow enough to get rid of its
chips, and a wide pocket without an island never, because peeling inward leaves the
last of the stock standing free in the middle. What has less than a fifth of the
cutter to go round is said to need one that cuts at its centre.

**What a facing pass took off.** Every operation after one that faced the *whole*
billet starts from where that left it (`rest.js` `billetTopAfter`, read off the facing
program's own moves): it comes down to, steps down from and travels a gap above that
height, whatever Top Z and the stock still say. Each used to be told the billet as it
was clamped, and fed through millimetres that were not there any more: 7 % of a faced
part's cycle, and half of a drilling pass. Held to picked faces or cut short beside a
clamp a facing pass lowers nothing, because the rest still stands and is what a rapid
has to clear. So every operation waits for the facing ahead of it to be computed, and
is out of date when that changes (`programsBefore`); it waits for nothing else, unless
it is a rest pass, which is made from everything ahead of it.

**Clamps and jaws.** A setup carries keep-out areas — rectangular jaws, round
clamps — that every operation in it machines around. Machining regions are
picked off faces of the *model*, which cannot express the commonest keep-out
there is: a clamp is not in the CAD file at all. Clamps are drawn in the
viewport in the same colour as their tree rows, positioned in setup
coordinates, and can be toggled off to see what the program would be without
them. See `src/engine/fixtures.js`.

**Raw stock is a size, not a coordinate pair.** A billet is width × depth ×
height plus where the part sits inside it. It used to be two absolute corners,
which is how the code wants it and the worst way to ask a person: a part
authored at (-250, -540) gave you fields reading "X min -250.4, X max -171.2".
The panel says what the billet works out to and warns when the part sticks out
of it.

**Stale results.** A toolpath is computed once and drawn until something
replaces it, so the moment you change a stepdown the picture on screen is the
*old* path and nothing said so. Every operation now carries a fingerprint of
what it was generated from; when the settings move past it the row shows ↻ and
the panel says the viewport and the G-code are out of date. A **Program**
summary on the setup lists the operations in machining order with their tools
and times, so a job reads as a sequence rather than as a pile of settings.

**Problems before the wait.** Checks that can be made from the settings alone —
a stepdown deeper than the cutter's flute, tabs that would run into each other,
a drill operation holding an end mill, a flat cutter on a 3D finishing pass — are shown
while the settings are on screen, instead of after a generate that produces
nothing.

**Results, not silence.** Every strategy can say why it produced nothing —
"pocket found no enclosed region", "no hole matches ⌀6±0.5 — this part has ⌀4.50
×3, ⌀30.13". Those diagnoses used to be G-code comments, which is the one place
a user staring at an empty viewport will never look. They now ride on the
generated program (`cl.notes`) and appear on the operation: a badge in the tree
showing cycle time, or a "!" when the pass cut nothing, and a **Result** section
in the properties panel with move count, cut distance, deepest Z, estimated time
and the warnings themselves. Generation reports the same thing in the status bar
by name.

**Speeds & feeds** — a tool carries its home RPM and feeds; an operation may
override any of them and inherits the rest. The panel shows derived numbers
(surface speed in m/min *and* sfm, feed per tooth) so a machinist can tell
whether the settings are sane rather than guessing.

Parallel finishing offers a **follow-slope** pattern: instead of straight passes
at a fixed angle, it runs evenly-spaced streamlines of the surface's steepest
descent, so the tool goes *down* a slope rather than across it. Spacing uses
Jobard–Lefer seeding — each accepted streamline offers seeds one stepover off
its flanks — because seeding on a lattice leaves gaps far wider than the
stepover, which in a finishing pass means uncut material.

**Simulation** — see below.

**Project persistence** — projects live in the browser's own filesystem (OPFS;
`doc/project-store.js`), one directory per project holding numbered versions, so
a save never overwrites the save before it. The **Projects in this browser**
dialog (under File) lists them
with their history and can open, download, upload, rename or delete any of them.
The session autosaves to the same store as a single whole-project file —
geometry included, because OPFS has no meaningful size limit where localStorage
had three megabytes and silently dropped every mesh past it. A browser without an
OPFS falls back to the old localStorage pair, and a session saved there is
migrated on the first save. The session remembers which stored project it is a
version of (beside it, in `cncam.sessionProject`), so a reload still saves into
the same drawer; a save still waiting on its debounce is made at once when the
page is hidden or closed; and one failed write does not stop the ones after it.
Switching "Keep the session" off forgets the kept session rather than restoring
it forever. **File → New project** discards everything and starts over — asking
first whenever there is anything to lose, drawings included.

**Hand-written G-code.** Two places the app writes lines it does not understand,
and one function (`post/format.js` `customBlock`) that decides how. A machine
carries `startGcode` and `endGcode` (`doc/machines.js`): the first goes after the
dialect's safety header — before it, and it would be read in whatever state the
last program left — and the second inside each dialect's footer, after the
retract and the spindle stop but before the end-of-program word, so a block that
parks the head in machine coordinates is not undone by a retract written
afterwards in work coordinates. A **command operation**
(`engine/strategies/command.js`) is the same idea in the running order: an
operation with no cutter, no geometry and no moves, whose CL carries a single
`raw` event that the post writes where the operation stands. It is an operation
rather than a note to edit the file, because being one is what puts it in the
tree, the undo stack, the project and the reorder.

A command operation belongs to the setup it sits in: it has no moves, but it
crosses a setup boundary like any other operation — the re-fixturing stop and
the next work offset are written *before* a command at the start of a setup, so
a probe block there runs on the new fixturing, in the new offset, with the
spindle stopped.

After either block the post drops what it believed about position, the spindle
and coolant, and keeps what it believed about the tool. The asymmetry is the
point: restating S or M8 costs one word and is never wrong, while restating T
after a hand tool change would swing the carousel straight after the operator
fitted the cutter — which is the case the operation exists for. Coolant becomes
*unknown* rather than off, so the footer does not assert an M9 for a pump it
never started. Presets for these blocks live in `doc/gcode-snippets.js`, in the
browser rather than the project, scoped either to one machine or to all — an
M-code that opens a guard on one control means something else on the next.

**Tool photographs** — a tool may carry `image`, a data URL of a photo of the
real cutter (`app/tool-photo.js`), taken from the webcam or dropped in as a file.
`toolIcon` returns it wherever a cutter is *identified* — the picker, the tree,
the operation panel — while `toolAssembly` always draws the generated silhouette,
because that one is about stickout and reach and no photo measures those. Photos
are centre-cropped square and stored at 384px, which keeps them at about twenty
kilobytes so they can ride along in a catalogue, an exported library and a
project file. `opFingerprint` excludes `image` for the same reason it excludes
`name`: it is a label, and a label cannot move a toolpath.

**A new model is usually a new part.** Importing one into a project that already
has a job in it offers to clear the setups and operations first, because they do
not come with it: the stock was measured off geometry that has gone, the datum
is a corner of that stock, and every operation's heights and picked faces were
chosen on a part that is no longer in front of you. None of that announces
itself — it generates, it posts, and it is wrong. Offered rather than done: an
assembly is a real thing, Cancel leaves the project exactly as it was, and
clearing is one Ctrl+Z. A project restored *without* its geometry is never
asked — that import is the repair, and the setups are what survived.

**Height gizmos** — the selected operation's top, bottom and clearance planes
are draggable in the viewport, so depths are set by putting them where they go
rather than by typing numbers. Typed or dragged, the four heights are kept in a
machinable order (clearance above the feed plane, above the top of the cut,
above the bottom): raising the top lifts the planes above it out of the way, and
an edit that cannot be honoured is refused with the reason rather than clamped
to a cut a micron deep. See `src/engine/heights.js`.

**Getting around** — `?` (or the toolbar's `?`) lists every key the app answers
to and the order a job goes together in. Both come out of one table
(`src/app/shortcuts.js`), so a key that is bound is documented and a key that is
documented is bound. `F` frames everything; `Ctrl+G` generates; `S` simulates;
`A` adds an operation; `H` hides the selected operation's path; `Ctrl+D`
duplicates it; `Delete` removes it, asking first when the deletion reaches
further than the row you clicked — a setup takes its operations with it, and a
deleted tool leaves every operation that used it unable to generate. Undo and
Redo grey out when there is nothing to do and name the edit they will act on.

**The screen is laid out in the order a job is built.** The bar across the top
reads left to right the way the work goes: the File menu and the project's name
(click it to rename; it is what every save and export is called), then which
machine — Mill or Lathe, the machine itself, its settings — then what the job is
made of — Import… and Tools… — and at the far end the program: Generate, Simulate
and Export, in that order, beside the G-code listing's toggle. Generate carries
the number of operations waiting on it (none generated, or generated from
settings that have since changed) and is only lit as the primary action once
there is a program to compute. The tree on the left folds by section and by
setup. The panel on the right is headed by what is selected — its kind, its
name as a box to type into, the one switch it has (an operation's "in the
program", a clamp's keep-out), the same menu its row opens on a right-click, and
a delete — so nothing about the selection is at the bottom of a scrolling panel.
With nothing selected it is about the project. The status line keeps the last
thirty messages a click away, and its right-hand end sums up the program in
front of you — how many operations, how many are generated, how long it runs.

The look is deliberately an instrument's: neutral greys, one muted steel blue
for "selected" and "the next step", and the status colours kept for what they
mean. Cutters are drawn in the grey of what they are made of rather than in a
colour per family; the family is in the shape of the end, which is what the
drawings are for.

**Getting to a program is a checklist.** Import a model, check the stock, propose
the operations, generate — ticked off as each is done, with the step you are on
as the button that does it. It stands down once there is a program, and it can be
folded away before that.

It used to have two more steps, and they were the two a newcomer stopped at: *pull
a cutter*, which put three hundred end mills between an imported part and its
first toolpath, and *add a setup*, which was a button with one sensible answer. An
import now makes the setup (`startSetup` in `app/actions/files.js`) and an
operation is given a cutter (`cutterFor` in `doc/feature-tools.js`).

What keeps that honest is `tool.suggested`: a cutter this app made up says so, in
its panel, until somebody says they have one like it. `ownsRack` counts only the
others. As soon as there is one — pulled, built, imported or adopted — the rack is
the user's own, and nothing is invented for it again: a proposal with no cutter in
it says what is missing. The flag is left out of the fingerprint, with the name
and the photograph (`TOOL_LABELS` in `app/op-status.js`), because saying "I have
this one" does not move a path.

It sits at the top of the project tree, not over the viewport. A panel that
explains the app by covering the thing you are working on is a bad trade after
the first thirty seconds, and the one thing a new user needs to see after
importing a model is the model.

**Which way is which.** The axes are drawn as labelled arrows, sized to the job,
and a triad in the corner of the viewport holds the orientation when the part
fills the screen and the origin is off it — three coloured lines meeting at a
point are a convention you have to already know, and a convention you have to
already know is not a label. Named views (Top, Front, Right, Iso…) are one
button each, because orbiting to "square on from the front" by hand is a game of
degrees and getting it *nearly* square is worse than useless.

**A lathe is not a mill seen from another angle.** On the lathe tab the grid
stands down — there is no table to put one on — the spindle axis is drawn
instead, and the viewport opens looking at the plane the tool actually works in:
Z running left to right along the bar, X up the cross-slide, which is how every
turned drawing in the world is laid out. The named views change with it: a lathe
is offered the three that mean something rather than six faces of a box it does
not have.

**Seeing one path at a time.** A finished job is eleven overlapping paths in one
colour, and the only way to check one of them is to look at it on its own. Every
generated operation carries a visibility toggle in the tree (Alt-click to show
only that one, `Shift+H` to bring them all back). Hiding is a *view* filter, not
an edit: the operation is still generated, posted and simulated, it does not
land on the undo stack, and it does not read as disabled. Operations are dragged
to reorder, because machining order is program order and doing that through a
context menu two clicks at a time is how orders stay wrong.

**Machining regions** — click faces in the viewport to mark them *machine only
here* or *never machine here*; regions are grown by the tool radius so the
cutter stays off them, and the picks are shown as coloured overlays.

**Drilling** scans a depth range rather than a single slice under the top face,
so a hole that starts in the floor of a pocket or on a step is found — and the
scan measures how deep each one goes, so blind holes of different depths are
each drilled to their own floor instead of all to one Bottom Z. When nothing
matches the drill, the operation reports the diameters the part *does* have.

**Speed.** Generating a ten-operation program took nineteen seconds, of which
about one was arithmetic: the worker pool spawned a worker per job and they
fought each other to compile the same engine module graph. Measured, a *trivial*
job on a cold worker takes 2.1 seconds and 5 milliseconds on a warm one. The
pool is now capped well below the core count and warmed at boot, so the
compiling happens while you are importing a model. **19.0s → 1.8s.**

Simulation went **3.0s → 0.34s** on the same program, from two things in the
innermost loop — it runs once per grid cell per move, tens of millions of times.
The current feeds were found by re-scanning every event on every move, which is
quadratic in the length of the program; and each cell allocated a three-element
array to iterate its sample points. A cursor, an unrolled loop, squared distance
comparisons, and an early-out for cells already below anything the move can
reach. Scrubbing 21 full-range seeks over 3.3M events costs 129ms.

The 2026-09 speed round found most of the waiting outside the engine:

* **Loading, 7.1s → 0.4s** on the dev server. `serve.py` listened on 127.0.0.1
  only and spoke HTTP/1.0, so every one of some 250 requests from `localhost`
  opened a fresh connection and waited out the browser's attempt at ::1 first.
  It now listens on both loopbacks, keeps connections open and answers an
  unchanged file with a 304. `sw.js` asks the network with `no-cache` rather
  than `no-store`: still never stale, but a reload re-validates instead of
  downloading the whole engine again for the page and each worker.
* **…and asked once, all at once.** Every worker loads the engine for itself, so a
  load was some 750 questions to the server, a round trip for each step down the
  imports. `sw.js` now asks about each file once per opening, about all the files of
  the last time together, and hands out its own copy when the answer is that nothing
  changed. At a 150 ms round trip the workers are ready after 0.8 s instead of 2.5, and
  one started after a Stop after 80 ms instead of 960. It found a hole in the promise
  as well: Chrome gives a reloaded page its modules from memory while their `max-age`
  lasts, ten minutes on GitHub Pages, and never asks the service worker. A reload
  after a push ran the old page on the new engine. The copies say `no-cache`, so they
  are asked for, and a worker started later gets the engine its page was opened with.
* **Generating again only computes what changed.** The fingerprint the tree's
  "out of date" badge already trusted decides it, so an unchanged job
  regenerates in ~25ms instead of ~1.4s and a one-operation change waits for
  that operation alone. Paths are drawn as each job returns.
* **Paths follow an edit.** `app/live-update.js` waits half a second after the last
  change and asks for a *quiet* Generate: the same function, that opens nothing,
  greys nothing out and leaves the status line to whatever the edit had to say. It
  is one run at a time. An edit made during a run gives up the jobs it has made
  pointless (`giveUpOutdated`), but only once they have been running for a second:
  a strategy is one synchronous call, so giving one up means ending its worker and
  compiling another, and a pass that takes 60ms is cheaper to finish than to stop.
  Pressing Generate during one waits for it, which is usually most of the work it
  would have done. Three things are left for the button: an operation whose last
  run took more than ten seconds (`doc.took`, measured in the worker, without the
  wait for one), one that failed or was stopped with exactly these settings, and
  one that deducts either of those — made now, it would be stamped as current
  against cuts nobody has computed.
* **One gesture is one redraw.** A group of edits (`Document.group`), an undo and a
  redo are announced once, when they are finished. Six proposed operations were
  thirty changes, each redrawing the tree, the panel and the scene; and because a
  group is put on the undo stack at its end, the last redraw had been told about
  the stack before it was on it, which left Undo greyed out after an import.
* **Posting the preview happens in a worker.** Printing and reading back a
  33,000-line program cost ~0.4s of main thread after every Generate; the
  document's toolpath store counts its own replacements (`epoch`), which is what
  lets the viewport and the panel tell "the same program" from "a new one".
* **Playback, 60ms → 0.1ms a frame.** The simulated surface re-uploaded every
  vertex of its position, colour and normal buffers on every seek — even seeks
  that moved no metal. Only the changed stretch is sent now (`markVertices` in
  `view/simulation.js`).
* Smaller ones: the tree re-counted every toolpath's moves on every redraw
  (16ms → 1ms; the cache was keyed by a `{xy, z}` object made fresh on each
  call, so it never hit at first); the backplot is built straight into typed
  arrays (38ms → 10ms); drop-cutter rows are walked as clipped runs (−20% on
  parallel finishing); waterline keeps each silhouette's offset (−40% with a
  flat cutter). All of these give byte-identical output — the tests in
  `src/test/speed.test.js` hold them to the slow way.

**Output** — generation in Web Workers → viewport backplot + time estimate →
**LinuxCNC post** (T/M6, G43, G81/G82/G83 canned cycles, G80), GRBL (drills
expanded long-hand, dwells as G4) or **Lathe** (G18 G7, X in diameter, T0101,
G97) → G-code preview panel with click↔viewport
cross-highlighting → export `.ngc`. Undo/redo throughout; project save/load with
v1→v5 migration.

**Arcs, including the ones that descend.** CL data is linear — every curve
reaches a post as a polyline, because that is what keeps the strategies, the
simulator and the verifier honest about one geometry — so the post looks back
over each run and asks whether it lies on a circle, within tolerance both of the
fitted radius *and* of the bulge each chord would gain. Runs may also descend: a
`G2/G3` with a Z endpoint is helical interpolation, which is what a bore or a
ramped boss actually is. Fitting only flat arcs left the case where this matters
most untouched — a bore posted as thousands of `G1` blocks on a path that is a
handful of instructions. A ⌀30 bore now goes from 593 motion blocks to 36. The
extra condition is that Z advances in proportion to the swept angle, so a pass
whose Z rises and falls over a form stays as lines rather than having the
controller run the Z straight through it.

Whether to fit them at all is a checkbox on the **machine**, not on the project:
one control takes `G2/G3`, the next takes it badly, and the lathe post here fits
none — so a project that roughs on the router and finishes on the mill needs a
different answer for each. It was a project-wide tick on the toolbar until
project v5, which migrates an off tick onto every machine in the file. The
dialect still has the last word (`post/core.js`), and how tightly a fitted arc
must hug the path it replaces stays a project option, because that is a
tolerance and belongs to the job.

**Where an operation starts.** An operation's first move is planned from the
operation alone, as one rapid to a point a millimetre over the stock — and a
program cannot know where the machine is when it starts, after a tool change, or
after a block somebody else's G-code has run. `G0 X32 Y-35 Z1` from wherever the
head stood is all three axes at once: the cutter skates across the stock where
it was touched off, or comes down on the far side of the vice from the changer's
park. Between two operations on one cutter it is the same diagonal across the
whole part. So the post (`approach` in `post/core.js`) lifts to the height the
operation itself travels at — its highest Z, which the app has already floored
above the tallest clamp — crosses at that height, and lets the operation's own
first move come down. It knows where the tool is after an operation, and forgets
it at a tool change, a new fixturing, a new datum, a hand-written block and a
tilted plane; the modal words go with it, because a hand change leaves the head
wherever the operator jogged it and a program that then omitted an X it "already
had" plunged there. The height is the operation's *setup's*, in that setup's
own coordinates. A level or rising approach keeps to one line, and the read-back
check ignores leading rapids by design (see *Reading G-code back*).

Next: pencil finishing, thread milling, and 3+2.

### Simulation

Watch the stock get cut away, with a timeline you can scrub both ways, play at
0.25×–50×, and step move by move. The stock is drawn as a solid billet — a top
height grid skirted down to the stock bottom and capped — with raw and machined
surfaces coloured differently and the cutter shown at the playhead. Shaded
from averaged normals, so a machined face reads as a face rather than as a
field of triangles — the step between two passes is a step in the *geometry*
and survives it, while the grid's own facets do not. (Facet shading is still
one switch away in Options, for anybody who wants to see the cells.)

The cutter's position comes from the wall-clock time on the playhead, not the
current step's end position — so a rapid moves at a real (settable) speed
across the screen instead of teleporting to its arrival point. Cells that get
cut down to the stock bottom drop just below the base cap, which reads as a
through-hole rather than z-fighting with the base.

**And what the cut asked of the cutter.** A shape cannot show that: a pass that
takes a tenth of a millimetre and one that takes the whole diameter leave the
same floor behind, and only one of them arrives at the machine in one piece. The
same sweep that carves the billet counts, per step, how wide a bite was taken and
how deep — so the transport says `1.00×D at 2.9mm deep`, names the operation it
happens in, says how far of the whole program is cut at more than three quarters
of the cutter's width, and takes you to the moment when clicked. Entries are not
counted: a plunge, a ramp and the circle a seeded peel bores are full width by
nature and the ramp angle governs them, so counting them would report every
program in the app at 1.00×D and say nothing about any of them. On a lathe there
is no radial width to hold anything to — the tool is a corner, not a disc — so it
reports the depth of cut instead.

Detail and the rapid rate come from two different places, on purpose. How
finely the stock is gridded is a *preference* — how good do you want it to
look, how long will you wait — so it is in Options with the rest of them. How
fast a rapid actually travels is a *fact about the machine*, so it is on the
machine record and travels with the file.

**One clock.** How long a move takes is worked out in one place,
`src/engine/motion.js`, and read by three: the estimate on the panels, the
timeline of the simulation, and the engine itself when two programs would cut the
same ground and it wants the quicker (`toolpath.js` `quicker`). It plans the
motion the way a controller does. Every move has a speed it would like, every
corner a speed it can be taken at — by how far off it the control may pass
(`pathTolerance`) or, on a curve written as chords, by the radius they are drawn
on — and nothing changes speed faster than the axes accelerate; a pass backwards
and one forwards settle what each corner is really taken at. Distance over feed
is what it replaces, and that was short by up to a quarter on a scallop pass over
a small part and by nothing worth mentioning on a long facing pass: which is to
say it was wrong exactly when two paths were being compared. A plain number for a
machine still means a weightless one, which is what most tests want.

The corner tolerance is not only for the clock. The LinuxCNC posts write it as
`G64 P`, because a control left in bare G64 keeps its speed "no matter how far
away from the programmed point you end up".

Cutting a height grid in place only ever runs forwards — scrubbing back would
mean replaying from the start every frame. So `src/engine/simulate.js` records
an event log instead: every cell drop stores its new *and* previous height, in
step order. Seeking anywhere is applying or undoing the events in between, so
reverse is exact and costs the same as forward.

**What one cell gets is solved, not sampled.** For a given cell and a given
move, the question is the lowest the tool's surface ever gets directly above it,
which is a one-dimensional minimum along the move. Both terms of it are convex,
so the answer is at one of three places: where the cell comes under the cutter,
where it leaves, or one turning point between them — and the first two are the
roots of a quadratic, so all three are arithmetic rather than search.

Sampling instead is a trap worth naming, because it looks right. Taking the two
*ends of the move* plus the closest approach gives the exact answer on a level
cut, which is most of a program, so roughing came out perfect and nothing looked
wrong. On a ramp those are not the same three points at all: a cell is deepest
at the last instant it is still under the descending cutter, and that instant is
in the middle of the move, where nothing was looking. A 15° ramp entry simulated
0.8mm shallow and a plunging ball nose 2.4mm — always in the same direction,
always showing material standing that the cutter had taken off, and shaped like
a ridge down the middle of the cut.

Measured against a brute-force sweep of the same toolpath, across every strategy
and cutter shape, the surface now agrees to within 0.016mm — and the exact
version is *faster* than the sampled one, because the discriminant that gives
the two contacts also says which cells are not touched at all, and that throws
out the corners of every bounding box before any work is done on them. See
`bench/` for the harness and the numbers.

**The setups are one billet.** A simulation is a height per (x, y) *in the
setup that owns it*, which is exactly right for one fixturing and useless
across two: turn the part over and "height" points the other way, so the second
setup used to begin from a full block and cut air through everything the first
had already taken off. The app admitted as much in its own status line.

What fixed it is refusing to build a second model of the metal. A finished
setup's height field is already a complete statement — in its own frame,
everything above `heights[cell]` is gone — so the workpiece is the *stack* of
those fields read through their own transforms: there is metal at a part-space
point when every setup's field agrees there is. Nothing is resampled into a
common grid, so a third setup adds a term rather than another copy of the part,
and the accuracy is each setup's own grid rather than some new one's. The
rotation is orthonormal, so the inverse is the transpose and there is no matrix
inversion in `engine/workpiece.js` at all.

One height per column is not enough, though, and the flip is what shows it. The
channel machined into the top is a void in the *underside* of the next billet:
the surface the cutter meets is still full stock, and the hole is waiting six
millimetres down. A height grid cannot say that, so the second setup drilled
happily down to the channel, stopped at its own programmed depth and drew a
floor across a hole. So a column carries its surface *plus the voids under it*,
found by marching it through the earlier setups' fields, and every height the
sweep writes settles down through any void it lands in. That is the difference
between a floor and a breakthrough.

Running the earlier setups is the price, and only the setup being watched keeps
an event log — the others contribute a surface and nothing else, which is a
fraction of the memory.

**And whether the program made the part.** Every other check in this app
compares a stage with the stage before it: a strategy against its geometry, the
linker against the strategy, the post against the CL data. None of them answers
whether the metal that comes off the machine is the shape that was asked for.
The simulation knows what the program leaves and the model says what it should
be, and nobody was subtracting one from the other.

So `engine/verify.js` does, per cell: **gouge** where the finished surface is
below the model, **excess** where metal stands above it that nothing will take
off. The two are not symmetric and neither is their treatment. A gouge is
absolute — a cut below the part is a cut below the part, and the setups that
follow only ever remove more — so it is measured against this setup's own
finished surface. Excess cannot be: stock standing proud in setup 1 is not
excess if setup 2 is about to take it off, so it is measured against the
workpiece above, after every setup has run.

The tolerance is not a fudge factor and the edges are the reason. A grid samples
the model at cell centres, and at a vertical wall one cell holds both the top of
the wall and the floor beside it — so a single cell straddling an edge reads as
a gouge as deep as the wall is tall, on a program that is perfect. What a grid
knows at a cell is not a height but the *range* of heights across it, so a cell
is judged against the range its neighbourhood spans: below all of it to be a
gouge, above all of it to be excess, and nothing said in between. A check whose
whole value is that it does not cry wolf cannot afford to outline every feature
on the part in red.

The viewport colours the stock by that same range rather than by a surface of
its own — green on the model, blue for metal still standing, red for metal cut
out of it — because a picture and a verdict that disagree about what an edge is
are worse than either alone. It is compared at the *playhead*, not against the
finished program: the billet starts blue all over, drains to green as the passes
bring it to size, and anything that goes red is not coming back.

The event log pays for itself twice here. Every drop records the step that made
it, so the worst gouge names the operation that cut it and the transport button
seeks to that move — no re-run, no second pass over the program.

On a job with one setup the workpiece *is* that setup's finished surface, so the
column march is skipped entirely and the whole check costs about ten
milliseconds on a hundred-thousand-cell grid.

The playhead is held in **seconds**, and the step is derived from it. Never the
other way round: steps are coarse in time (one plunge can run for seconds), so
re-deriving the clock from the current step snaps it back to that step's start
every frame and playback freezes. `PlaybackClock` exists to keep that honest and
is covered by a test that runs 12 simulated seconds of frames.

**Turning simulates too**, and it is the same machinery one dimension down. A
milled part is a height for every (x, y); a turned one is a pair of radii for
every z — the outside and the bore — because the work is spinning and every
angle sees the same tool. So the surface is two lines, the cells are Z samples,
and the event log, the playback cursor and the timeline are unchanged. Cutting
pulls a ring inward; boring and drilling push one outward, which is the same
event with the sign the other way and is why a drill leaves a visible hole
rather than nothing at all.

Three things about it are worth stating, because each was wrong once and each
looked like a different bug:

- **The metal comes off where the tool is.** A turning pass is *one* CL move
  sixty millimetres long, so recording one event step for it made the whole
  length of bar vanish on a single frame — a picture of a diameter changing, not
  of turning. The simulator walks each move in pieces and records a step for
  each, while the program keeps the single move that belongs in it. Emitting
  sixty G1s where one is correct would have been the wrong place to fix it.
- **The work spins.** A smooth cylinder rotating about its own axis is
  indistinguishable from one standing still, so the metal carries a faint
  circumferential shading with a witness line in it, and the rotation is a
  function of the playback clock — scrubbing back and forth lands the same way
  every time.
- **The tool is on the right side of the cut.** The holder used to be drawn
  toward −Z, which is the direction a right-hand tool *travels*, so it was
  permanently buried in metal the tool had not reached yet. A right-hand tool
  trails toward +Z, through metal it has already removed. And an insert is a
  flat plate lying with its rake face up: its outline is in Z and Y, and the only
  thing it occupies radially is its own thickness. Standing that outline up in
  the ZX plane — which is the tempting reading of "the plane the tool moves in" —
  gives an insert twenty millimetres tall in the one direction it has five, so
  half of it is inside the bar at all times. A parting blade is the other way
  round, and gets the other placement, because its depth genuinely is radial.

This is also the end-to-end check on turning. `turning.test.js` runs whole
programs through the simulator and measures the finished bar against the model,
which is how the nose-radius convention got settled: two strategies can each be
internally consistent, agree with every assertion about their own toolpath, and
still disagree with each other by 0.4mm.

### Threading, and what a lathe feed is

Threading passes are marked as **spindle-synchronised** and the lathe post
writes them as `G33` with the pitch as `K`. That is not a formatting
preference: the carriage has to be locked to the spindle encoder, because a
thread fed at a rate that works out about right starts every pass a little
further round the bar and destroys the form. A post with no synchronised motion
refuses to pretend — it writes a warning into the file instead of a `G1`.

A lathe feed is **per revolution** (`G95`), which is what keeps the chip the
same thickness at every diameter and what the figure on the insert box means.
CNCAM holds mm/min throughout and the post divides by the spindle speed, in one
place. And the spindle can hold a **surface speed** (`G96`) rather than an rpm,
with the maximum-rpm clamp that is not optional — as a facing cut reaches the
centre the commanded speed goes to infinity.

### Rotary wrap

The other thing a 4th axis does, and the opposite of indexing: indexing swings a
face under the spindle and *locks* it, then cuts three-axis; a wrap turns the
rotary while the tool is cutting. Neither can do the other's job — there is no
angle at which a spline lies flat.

It is the same trick as the tilted work plane, which is what keeps
`engine/wrap.js` to a page. Unroll the cylinder's surface and it is a rectangle
π·D wide; anything on that rectangle can be programmed by the ordinary flat
strategies against an ordinary flat billet, because on the unrolled sheet it
*is* flat. The only difference between that program and the one the machine runs
is how a coordinate is spelled, and spelling is the post's job. So no strategy
changes, the CL data is the same CL data, the simulation is the same simulation,
and the wrap is a fact about the setup applied on the way out — one description
of the geometry, in one place.

Three things fall out of that and each is worth stating.

**Z is untouched**, which looks wrong and is not. It works because the datum
sits on the *top of the bar*: the tool is always over the axis, so whatever
angle the work is at, the surface under the tool is at the same height. Set the
datum on the rotary centreline instead and every depth in the program is out by
the radius — which is why the panel says so where the diameter is typed.

**Arcs cannot survive it.** A circle on the unrolled sheet is not a circle round
the bar, so a G2 written in X and A cuts something else entirely. Wrapped
operations are posted as lines, and that is not a limitation waiting to be
lifted.

**The feed is not a feed.** F is millimetres per minute on a linear move and
degrees per minute on a rotary one, and a control has no way to know that this
particular degree is worth three tenths of a millimetre of surface. The answer
every control agrees on is inverse time: G93, where each block says how many
minutes it should take. And the number is free — the surface distance *is* the
flat move's own length, because that is what unrolling means, so there is no
trigonometry anywhere in the transformation. It is switched on at the first
move rather than at the top of the operation, because a tool change stands
between the two and M6 leaves the feed mode where it pleases on half the
controls this posts for; and it is switched off at the end, because a program
that inherits G93 from the pass before reads every later feed as a duration.

The one mistake the transformation makes easy is a pattern wider than the bar is
round: it wraps over itself and the second lap cuts through the first, which on
the flat program is invisible because there it is simply a long one. So it is
measured and said — "75mm across the wrapped axis and ⌀20 is only 62.8mm round —
it turns 430° and cuts over itself".

The post's own round-trip check sits this one out, and says why: a wrapped
operation is posted in a different space from the one it was planned in, and
walking the two paths side by side would be comparing millimetres with degrees.

### Threads, and the hole they go in

Drilling was the whole of the hole story, and a drilled hole is a hole nobody
asked for — it is the hole a *fastener* goes in, and getting there takes three
more operations. All three find their holes the same way drilling does, because
a hole is a hole and there is no second opinion to be had about where they are.

**Spotting** works out its own depth. A cone of the cutter's point angle, sunk
until it is as wide at the surface as was asked — typing a depth for that is
asking somebody to do trigonometry with a different answer for every tool in the
drawer. Asked for nothing, it takes the cone out to the hole's own diameter,
which chamfers the mouth as well as starting the drill.

**Tapping** is not drilling with a different tool, and the difference is not the
feed rate. A tap is a screw: one turn advances it one pitch, and if the axis and
the spindle disagree by a thousandth it either pushes itself out of the hole or
snaps off in it. That is a *mode*, so it is stated as one — `cl.tapping(pitch)`
— and the hole itself stays an ordinary DRILL move. Nothing downstream had to
learn a second kind of hole: the simulator carves it, the timeline times it, the
viewport draws it, all unchanged. Only the post reads the mode, and writes
LinuxCNC's G33.1 Z K block or says plainly that this control cannot rigid tap and
falls back to the reversing-spindle idiom, which needs a tension-compression
holder and breaks taps in a solid one.

Two things a tapping pass knows that a drilling pass does not. It looks for the
*tapping drill* — an M6 goes in a ⌀5 hole, and searching for ⌀6 finds every
clearance hole on the part and none of the ones to be tapped. And it stops a
blind hole short by the tap's lead, because the first few threads are ground
away and cut nothing at depth; driving a tap into the floor of a hole is the
commonest way to lose one.

**Thread milling** is the one a machine without rigid tapping can do, which on a
hobby machine is most of them. The path is a helix and it is emitted as one:
fine chords that the post's arc fitter refits into helical G2/G3 — a seven-hole
threading program comes out as 283 blocks from 3,092 moves. Which way round the
helix goes is all four combinations of inside/outside, right/left hand and
climb/conventional, so it is computed rather than assumed. The cutter has to fit
down the hole *and* reach the wall, which is about two thirds of the diameter,
and a cutter that cannot orbit is refused with that sentence rather than with an
empty toolpath.

The thread size is not typed either. A hole takes the thread that is its own
diameter plus one pitch, which is the tapping-drill rule read backwards, so the
operation threads whatever it finds and names the sizes it cut.

### Reading G-code back

The post is the one stage nothing downstream checks. A strategy is verified
against the part and the simulator against the CL data, and then the text that
actually goes to the machine is trusted because it was printed by code that
looked right. `src/post/parse.js` closes that loop: it parses a program back
into motion, and `engine/backplot.js` turns that motion into **CL data**.

Which is the whole trick. Everything downstream of a strategy — the backplot in
the viewport, the simulation, the timeline, the cycle-time estimate, the load
report, the verification against the model, the G-code panel with its
line-to-move mapping — works on CL data and knows nothing about where it came
from. So a file from another CAM system, or one somebody typed, arrives by a
different door and gets all of it. Not one of those features needed a second
implementation.

The parser is modal in the ways a control is and only in those: units (a G20
program comes back in millimetres, feeds included), distance mode, plane —
a G18 arc read off I and J is not a slightly wrong arc, it is a straight line
through the middle of the part — feed, tool, and the canned cycles. Arcs come in
both spellings; R is ambiguous by design, two arcs pass through the same two
points at the same radius and the sign picks between them, which is exactly the
sort of thing reading a file back is supposed to catch. A canned cycle stays a
cycle, because the CL data has a drill move for precisely this reason: a G83 is
one hole, not eleven pecks the simulator would then have to recognise as a hole
again. Anything it does not understand is *reported* — a program half-read is
worse than one not read, because it looks like an answer.

**Comparing two paths** is harder than it sounds, and the two obvious methods
are both wrong. Point for point fails because the counts legitimately differ:
the post fits a run of short lines into one G2, and reading that back expands it
into chords near the originals rather than on them. "How far is each point from
the nearest point of the other path" is the natural fix and a trap — an arc
posted the wrong way round traces *the same circle*, so every point of one path
lies on the other and the distance is zero. A shuffled program scores zero too.

So both paths are walked from start to end together, each at its own pace, and
compared where they are at each step — by *fraction* of each path's own length,
because arc fitting makes the two lengths differ by design and walking by
absolute distance turns four parts per million into a drift that reports a third
of a millimetre of "post bug" on an eighty-metre roughing program. Leading and
trailing rapids are trimmed off both: a post is entitled to add a safe approach
and a retract, and what is being checked is the path through the metal.

Each operation is judged against the tolerance *it was posted at* rather than
against one fixed number. The arc fitter never works tighter than the path was
written at, so an adaptive pass planned at a tenth of a millimetre is
legitimately a tenth off its polyline and a finishing pass is not; one threshold
either cries wolf on roughing or sleeps through a fault on finishing. Which
operation a line of the file belongs to is not guessed either — the post already
writes it down for the G-code panel, and that map is read the other way round.

**What the checks are, and what they are not.** Travel limits and clamp
clearance are read off the program. Rapids that take metal are *not*: read off
the geometry that is a guess — "a G0 that travels while below the top of the
billet" — and it fires on every stay-down link this app makes on purpose. A
warning that fires on correct programs is a warning nobody reads. The simulation
had the in-process stock in front of it, so it counts them instead, and a G0
that removes a hundredth of a millimetre or more is reported with the depth and
the moment. That check now runs on programs this app generates too, which is
where it belongs.

**And the rest of the tool.** The sweep that carves the stock is the cutter's
flutes; above them stand the shank and then the holder, both wider than the slot
the flutes cut, and a pocket deeper than the cutter reaches has the holder
coming down on the wall beside it. The simulation tests every cylinder of the
tool above the flutes that is wider than the cutter (`bodyCylinders` in
`engine/tool-geometry.js`) against the stock at the end of each step and at the
bottom of each hole (`bodyTouch` in `engine/simulate.js`), and reports how many
steps and how deep as `sim.bodyCut`. Nothing is looked at while the tool is
higher than its holder can reach, so a program that stays clear costs nothing.
The panel's own reach warning is the conservative version of the same question —
it assumes the slot is only as wide as the cutter — and this one is the
answer for the metal that is actually there.

**And a tap, and a thread, that were given no hole to follow.** Two more programs
are perfectly good paths and break the tool on the first cut, and neither can be
told from the file: a tap whose tapping drill was left out, or put after it, or
stopped short of where the tap goes; and a threading pass cut in a bar the
operations before it were to have bored or turned down. The simulation knows what
was in front of them. A tap's cycle is judged on how much of its disc was metal
when it reached the bottom (`countTap`): the flat of a tap is smaller than its
thread and drops through a drilled hole, so the share is nothing there and three
fifths in solid metal, whatever the size. A threading insert cuts a groove no
deeper than the V of its own form, 0.87 of the pitch, so a synchronised pass that
takes off more than the pitch is not cutting a thread (`sim.threadCut`) - which
also happens where its flank runs into a shoulder or the floor of a hole it was
not given room to run out of. Both are reported the way a rapid through metal is,
in the program status and in the G-code check.

### Simultaneous 5-axis (beta)

Behind **Options → Experimental → 5-axis milling (beta)** (`fiveAxisBeta`, an
app preference — the engine runs in a worker with no settings, so the switch is
read in the app layer: the picker hides the card, `opBlockedReason` refuses an
operation made with it off, the setup panel and machine manager hide their
rows). An operation already in a file stays in it with the switch off; it just
will not run. Everything lives in `src/engine/five/` plus `post/five.js`.

**The CL always carried the axis.** A move is `[op, x, y, z, i, j, k, feed]` and
`(i,j,k)` has been the tool axis since v0 — constant `(0,0,1)` until
`strategies/finish5.js`. `program.fiveAxis` says whether any move leans, so every
consumer keeps its 3-axis path *literally* untouched for the rest
(`simulate.js` dispatches per move: both ends vertical → the analytic `cut()`,
anything else → `cutTilted`; `sim-golden.test.js` holds five 3-axis simulations
to byte-identical hashes). Two traps in the pipeline were fixed on the way:
`dropRedundantRapids` compares the axis as well as XY (or a swing at clearance is
"redundant" and the tool tilts on the way down), and a strategy must never call
`cl.simplify()` (collinear merging forgets the axis between points).

**One description of a tilted cutter.** `five/tilt-kernel.js` solves the lowest
height of the cutter over a vertical line — each segment of the silhouette
`tool-geometry.js` already describes is a cone, a cylinder or a flat annulus, and
a vertical line meets it in the roots of a quadratic. The drop-cutter kernel
(`buildTiltedKernel`/`leaningKernels`, same shape as `buildToolKernel`, so
`dropCutter` runs on it unchanged) and the simulator's stamps (`tilt-sweep.js`)
are both read from it. A cutter is a solid of revolution, so one grid per tilt,
read back through a rotation, serves every azimuth — that is what took planning a
dome from 17s to 2s and simulating it from 27s to 3s. The CL tip is the *pole*
of a ball, not its lowest point: `lowestZ >= stockTop` shortcuts that test the tip
are wrong for a leaning tool.

**Kinematics** (`five/kinematics.js`) is table-table only: `trunnionOf` accepts a
tilt about X or Y carrying a turntable about Z (turntable last in the machine's
rotary list). The machine position of a point is `c + R·(p − c)` with `c` the
rotary centre (`setup.five.pivot`) — tool length never enters. The closed-form
solve is `indexing.js solveAxisVector`; `chooseAngles` picks between its two
branches ((A,C) and (−A,C+180)), unwinds to stay continuous and inside the
limits, and holds C at the pole. `recentre` brings the axes back within half a
turn of zero, which the post does at a moment the tool is clear of the work: a rapid
that swings the spindle, or the first move after the tool has been lifted out
(`unwindsBefore` / `liftedAfter` are the one description — the post, `checks.js` and
`finish5.js` all call them; a pass split because the turntable ran out of room
resumes from the same point with the same axis, so there is no swing to unwind in).
Which
way each axis counts is `rotary[i].sign`; whether the control keeps the tip itself
is `machine.tcp` (`kins` | `g43.4` | `none`).

**Following the surface** (`strategies/finish5.js`). The lean the law asks for is the
surface normal (robust plane fit, so a tread beside a riser is not read as a wall),
faded to vertical below `flatBelow` of slope, then smoothed as a *vector* (that is what
lets it cross the pole). The turntable follows the lean's *direction*, a half-turn
quantity — (ψ+180°, −m) is the same axis, A going through zero while C stays put. A ball
nose cuts the same surface from a few degrees off the normal, so `relaxLean` lets the
direction stray by `axisTol` and finds the shortest string through that freedom, in the
plane of the lean: a lean within the tolerance of vertical is *free* (any line through
the pole is within reach of it) and carries no direction, which is what keeps a lean
that passes the pole at two degrees from sweeping a half turn of C. What is left is
inherent: the normal's direction turns half a turn round each hill, and the rotaries
slow the feed there (a sine surface with 3mm of relief per 25mm is about 1.4× the
time at 900mm/min). The strategy also *walks the angle solver itself* — same solver,
same order, same unwinding rule — and lifts out and resumes where C would come within
25° of its stop, so no cut ever flips branch. Its `five: { rotary }` job argument
comes from the machine (`program.js five5For`); without one it assumes A ±120 / C ±360.

**The post** (`post/five.js`) turns tip and axis into blocks. Each move is cut
into pieces so no block swings the spindle more than 2° or a rotary axis more
than 10° (halving stops when it stops helping — the first step off the pole is
one turn no finer cut avoids), and without TCP so the tip stays within 0.01mm of
the CL's line (joints interpolate linearly, the tip follows a curve). An operation
ends with the table back at zero: "upright" is a direction, C is free there, and a
3-axis program after it reads its XY in the machine's own frame. A 5-axis
operation the post cannot write (no trunnion, setup not switched on, also indexed
or wrapped, no pivot without TCP, a dialect with no `fiveAxis` hook such as GRBL)
is not written at all: a `5-AXIS OPERATION NOT POSTED` comment and no moves.
`parseGcode(text, { kinematics })` reads A/B/C, `G43.4` and `G93` back into tip and
axis, and `checkPost` compares both against the CL — the axis to 1.5° — so a
mirrored axis is a failed check and not a mirrored part.

**What it asks of the machine, the clamps and the cutter** is three separate
checks because none is in the toolpath: `five/checks.js` (axis limits, flips, the
pole, whether the rotaries can follow the feed, and the linear travel *as the
table carries the tip*), `five/fixture-hits.js` (the leaning tool as rings along
its length against each clamp as a prism — the 3-axis keep-out is a column grown
by the cutter, which says nothing about a holder off to one side), and the
simulation's `findings` / `five` records (holder in the metal, rapids in metal,
and metal removal rate with the radius on the cutter the work is done at,
weighted by volume). Findings are capped at 200 and carry their step; the
timeline's label counts them and steps through them on click.

**Limits, said once:** the heightmap holds one height per XY cell, so the part
is seen from above and an undercut is neither machined nor shown (the assistant
warns when more than 3% of the surface faces down above the base); the post's
sign convention has not met a real machine, which is why the assistant makes
"jog A and C and look" an item with its own button.

### The 2026-11 round: nine additions

Each of these is checked against something written down in its own test, not
against its own idea of the answer.

- **Setup sheet** (`app/job-report.js`). A pure builder over the document; the
  renderer is `showSetupSheet`. It prints `effectiveCutting`, never the tool's
  own numbers.
- **Probing** (`doc/probe-macros.js`). Text only. `post/parse.js` knows G38.x,
  G28/G30, G10, G92 and G53 as *no-path* codes: before, a probe's Z was read as
  a feed move and `checkPost` called the file ten millimetres off its own
  toolpath. The spindle is stopped before an `M0` (GRBL's `M0` leaves it on) and
  `G90` is restored.
- **Materials** (`doc/materials.js`, `engine/cut-check.js`). `setup.material`,
  not in `setup.stock` (the fingerprint hashes the whole stock). `suggestCutting`
  takes a material and a radial engagement (chip thinning). Spindle power is a
  machine field; 0 means not stated and the check stays quiet. The visual
  `stockLook` setting defaults to "match the setup".
- **Feed from the cut** (`engine/feed-opt.js`). `simulateRemoval({ moveLoad:
  true })` records width and depth per CL move; the key is **absent** otherwise,
  because the frozen simulation hashes hash every key. The optimiser returns a
  *new* CL sharing the same moves with feed events. Ceilings are floored, never
  rounded across. `fastestFeedOf` makes the machine checks read the events. A lead,
  a ramp or the step onto a ring is slowed like any cut and never hurried; a plunge
  is left alone. Feeds a strategy set along the way from its plan (adaptive) give
  way to the ones measured, scaled from the feed most of the cutting ran at.
- **Running order** (`engine/order.js`). Two operations may swap only if neither
  reads earlier, they are not in the spot→drill→tap chain, neither is a
  through cut-out, and their cut footprints (a grid, tool radius grown) do not
  touch. It is accepted only if the clock says it is faster.
- **Recognition** (`engine/features.js`, `doc/feature-tools.js`). From the
  triangles, by slicing — the same way the strategies find holes, so a
  proposal is never a feature the generator cannot see. It sets no picks: an
  empty include list means "machine everything", which is what is wanted.

  The plan is for the whole part, so it starts from the room the part leaves in its
  billet (`engine/spaces.js`): which of it stands open to the side, which is closed
  in, and what a disc of each size on sale cannot sweep of either. Open ground or a
  slope anywhere: one roughing pass over everything, the floors with the same cutter
  (`levelOnly`), one finisher for the slopes (rings, rows or levels by how steep most
  of them are), the outline. Nothing open: pockets are entered from above, and the
  outline, which then frees the part, is last. What the first cutter leaves is a
  corner, a corner drawn sharp or a gap, and each names the largest cutter that
  clears it; `Cutters` picks a run of up to three sizes from those by minutes, at the
  cube of the diameter for clearing and a fixed price for a tool change, and every place
  has to meet one that is stiff enough to go to the bottom of it. A pass is held to the
  floors its cutter is stiff enough for (`bottomZ`). Roughing does not get into a gap
  less than `ROOM` wider than its cutter, because it keeps an allowance off both walls;
  a pocket and an outline are cut to size and go in with a tenth (`been`, `GAP_FOR`).

  With nothing to rough, the outline, the pockets and the bores pick their cutters
  together (`choose`): each tool change is paid once, so what is quickest for one
  depends on what the others take. A 2 mm plate is cut out with the ⌀4 its slot was
  made with, a 12 mm one with a ⌀12, which then does the bores. Outlines go by the area
  of the wall over the diameter to the power 1.3, bores by the length of the helix
  `bore.js` would really take. Both were measured with ⌀2 to ⌀16; before, the cutter made
  for a small recess was used again for everything it went into, and a ⌀25 bore beside
  one took three times as long. Over 600 random parts it is 8% off the time to cut them.

  Each says how deep it goes, twice: `depth` between the walls of the place itself, and
  `reach` below the top of the part, which is as deep as there can be a wall beside it.
  A cutter that is made up for a proposal is given that reach (`lengthen` in
  `doc/feature-tools.js`): a neck behind the flutes of an end mill, longer flutes on a
  drill. A bore says `along` as well: there the whole length goes round against the
  wall, and a shank as wide as the cutter rubs (`shankRubs`). One of the user's own is
  picked by it, and is said to be missing when only short ones go in. Before that a ⌀5 went 23 mm down a gap with its ⌀6 shank in both
  walls: `sim.bodyCut` finds it, and every plan that is tested is asked.

  A hole is drilled, bored from ⌀16 up, and milled where a narrower one goes on from
  its floor or it is shallow with a flat one.

  `milling-plan.test.js` makes the plans the way the app does and lays the billet
  against the part. Six hundred random parts through the same loop found most of
  what is special-cased here and in the strategies, each one a cut that looked right
  in the list; a plan may leave corners drawn sharp and the cone of a drill point,
  which are said, and nothing else.
- **A warning that is answered** (`ANSWERED` in `app/op-status.js`). A note can say what
  it is `about` (`cl.warn(text, about)`). Roughing says what stands where its cutter was
  too wide, and with a narrower one over the same ground further down the list that is
  a note and no warning: else every plan of a part with a narrow slot had a triangle
  beside its first line, and a triangle that is always there is not read.
- **Recognition of a turned part** (`engine/turned-features.js`). From the two
  profiles the strategies plan from (`turningProfile`, `boreProfile`), and with
  `enclosedRecesses` from turning itself for the grooves, for the same reason. A
  profile is a sample every couple of hundredths, dilated by one so that no pass
  cuts into the part, which is right for a path and wrong for a number on a drawing: a
  3 mm groove read 2.96 wide has no 3 mm blade that fits it. So sizes are read back
  off the mesh's own corners (`drawnSizes`). The order is a turner's: the hole is
  drilled while the bar is stiff, roughing before boring, grooves before the finishing
  pass that has to cross them, parting off last. An operation added by hand to a program
  that parts off goes in front of that. One blade does the grooves and the parting where
  one fits, because every other blade is a tool change. `turned-features.test.js` makes
  every plan and lays the simulated bar against the part.
- **Pencil and scallop** (`strategies/pencil.js`, `scallop.js`, on
  `prepareFinish` in `parallel3d.js`). The residue a ball leaves is the *lowest*
  its underside reaches over every position that covers a cell (a minimum, not a
  maximum: a first version took the envelope and traced the outside of the
  part). The crease is the middle of the band that residue makes, thinned to a
  line; on a line square to it the pencil sits where the cutter's height bends
  upward most sharply, which is where it touches both faces. At its end it goes on for
  as long as there is such a place, round a corner as well: the short side of a pocket
  little wider than the cutter is all corner to the band. Scallop's distance
  field is measured over the *part's* surface (over the geometric mean of that and
  the tool's own path where the surface curves away), by 16-neighbour shortest
  paths from an edge closed in on by the drop cutter; contours by marching squares
  for every level in one sweep, and a line down the middle where the last two
  leave more than a spacing between them.
- **Surface finishing** (`geom/drop-cutter.js`, `strategies/surface-passes.js`).
  The drop cutter is exact: a cutter is a convex height above its tip, so over a
  triangle the contact is where the flank is parallel to it or on an edge, and
  both have closed forms (a bull nose on an edge is the root of a quartic, closed
  in on). Tiles of the plan that know their highest point keep it to 1–3 µs a
  question on 300 triangles or 130,000. It also says *what* it touched, and that
  is what plans the pass: resting on a face the cutter is finishing; on the head
  of a wall with nothing under its axis it is only passing, and the rows stop.
  They fall into fields, each worked from one side to the other, and the foot of
  every wall is run along once, a radius off (`wallFeet`), instead of going up and
  down the wall a stepover apart. Rows stop short of a wall by what the roughing
  left on it, and laps come to it at a slant, because meeting 0.3 mm on a 10 mm
  wall head-on is 26 mm² of chip. `angleAuto` picks the raster's angle from a
  coarse survey (`quickestAngle`); extra rows on steep ground were tried and
  dropped (1.3% more of test-slope within 0.02 mm for 22% more time). A cutter
  with a flat end leaves no cusp on level ground, so behind a roughing pass it
  takes that in rows `stepoverFlat` apart (`spareRows`): a third of the time on
  test-step-plate for the same surface. `levelOnly` keeps it to that ground
  (`onlyLevel`): elsewhere the cutter counts as passing, so rows and laps end at the
  foot of a slope as they do at a wall, and a ball with rest machining on follows
  with the slopes alone. A shelf narrower than half the cutter counts as that ground
  too, though its axis never stands over it. Ground that is left out as finished still
  counts as the head of the wall under it. The axis goes a radius past the billet,
  because the lower edge of a slope is cut by the side of the cutter that hangs over it;
  the 5-axis finisher shares the window and does not, standing square to the surface.
- **Where the roughing never was** (`engine/standing.js`). A finisher takes the part
  for all there is but for the steps a roughing leaves, and a channel as wide as the
  roughing's cutter, which does not go in with its allowance, stands to the top of the
  billet. Worked out from the part and the cutters of the passes ahead, since whoever
  plans a finisher has no toolpath but its own. Hops go over what may stand there, a
  pass over the floors leaves such ground to a clearing pass and says so, and any other
  warns of it, where the place is longer than the cutter is wide. `at` errs to metal and
  `missed` to none, so that a hop is never too low and a warning never false. A clamp keeps
  a roughing cutter its own radius off and a smaller finisher only its own, so the band
  between the two stands to the top of the billet round every clamp; a region does the same
  along its edge. The app hands over where the operations ahead were kept out
  (`operationsBefore` in `app/actions/program.js`), `roomOf` asks whether the cutter was
  let stand at a place, and one whose region is not known in places counts for neither
  answer. Whether a cutter stands in such a place is asked at
  its own position, since in a channel as wide as itself it has a few tenths to stand in;
  how long the place is, of the ground, three points to the radius.
- **Cleared ground** (`engine/rest.js`). What the passes ahead took off is read off their
  programs: the cutting moves at or below a height, each as wide as its cutter is there. The
  window hands the worker those programs (`regions.before`) and the engine works the ground
  out where it is needed (`clearedFor`), from the deepest level up, so a move is given its
  width once and not again at every level over it.
- **Waterline laps** (`planLevels` in `strategies/waterline.js`). Full laps for the steepest
  ground, halved where a stretch needs finer. How many full laps decides what the halves come
  to, so every number up to twice the fewest is tried against the rings at up to 24 heights,
  with what each point of them needs: its slope for the cusp, and a light step where the
  roughing left stairs.
- **Holes left to the drill** (`engine/hole-caps.js`). To a milling strategy a round
  hole is a way down that the cutter fits, so a roughing pass with a small cutter went
  down every one of them in a helix, ten times as long as the drill takes, and a
  finishing ball dived into holes nothing had opened yet. `drilledUpTo` closes the holes
  up to that size with a disc over the mouth, on the copy of the part the strategy is
  given and nowhere else. A cap lies in the face the hole is in, to the last digit: a
  hundredth above it is one more level for the roughing to stop at.
- **V-carve** (`strategies/vcarve.js`). At depth d the centreline is the shape
  inset by `tip/2 + d·tan(a)`; the groove wall is the flank of the V whatever is
  on the tip. A sharp V cannot make a flat floor: the clearing passes keep the
  ridge under 0.04 mm. The plug of an inlay is the shape pulled in by
  `cap·tan(a) + gap`, so that turned over it sits in the recess with `gap` all round.
- **Copies** (`engine/instances.js`). `setup.instances` is the list of *copies*
  (the original is not in it), in the machine's X and Y after the setup's
  orientation. `resolveSetup` expands them, so everything that reads the setup's
  meshes sees them; `resolveRegions` takes `transformMeshFn` returning one mesh
  or several, so a picked face is on every copy.

### Reachability

Toolpaths are planned against the part's **downward silhouette** — the union of
its cross-sections at and above the current depth — not against the bare slice
at that depth. A vertical cutter is blocked by everything above its tip, so
under an overhang the slice is small while the real obstruction is large;
planning from the slice alone puts cuts where the tool can never reach. See
`src/geom/silhouette.js`. The 3D strategies enforce the same thing through a
drop cutter: the finishers' is exact, on the triangles (`src/geom/drop-cutter.js`),
and the raster one in `src/geom/heightmap.js` works on a heightmap deliberately
conservative (dilated by one cell) so rasterisation can never invite the cutter
into the part.

**Cracks between triangles that meet.** The silhouette is a union of projected
triangles, and two triangles that share an edge only as a T-junction — a vertex
on the edge of a neighbour that does not have it — meet exactly while the
coordinates are exact and a few nanometres apart once the mesh has been turned
(a setup's rotation rounds every vertex to float32 on its own). Clipper's grid
is 10nm, the union keeps the two pieces apart, and a pocket's rim comes out as
three pieces instead of a ring: the pocket is a notch in the outline and no
longer a hole in it, so nothing finds it. `SilhouetteStack.healed` closes those
cracks (`closeLoops`: grown by the rounding and shrunk back) and takes the
closed loops only when they change how many features there are or how many of
them are holes — growing and shrinking gives the same polygon with other
vertices, and every toolpath starts where its loops do. A mesh whose every edge
belongs to two triangles cannot have such a crack and is not touched at all.

## Tests

`node src/test/node-run.js` runs everything that does not need a DOM. The rest
(`ui.test.js`, and anything touching `src/app/` or `src/view/`) only runs in the
browser, at `/test.html` on the dev server. Both hosts run the same list from
`src/test/all.js`, so a new test file goes there or it runs nowhere.

On the command line every file has a process of its own and one runs per core;
in the browser they share a page and run in a row. So a test file may not lean
on another having run first, and one that sets a global puts it back — the
command line will not notice, and the browser will. `--serial` runs them on the
command line the way the browser does, for telling the two apart.

## Layout

```
index.html          app entry (import map for vendored three.js)
test.html           in-browser unit test runner
vendor/             pinned static dependencies (three.js, occt WASM) — see vendor/README.md
src/
  app/    UI shell: layout, project tree, main wiring, keyboard table,
          strategy catalogue + picker, and props/ (the properties panel, split
          into the shared field renderer, the read-outs, the setup panel and
          the operation panel) and actions/ (setup space, program, files,
          editing)
  view/   three.js viewport (Z-up scene, model display, framing), labelled axes
          and the corner orientation triad, named views (plain data, so the
          toolbar can offer them without pulling three.js in), height gizmos,
          removal simulation display
  io/     file pickers, STL/OBJ parsers, DXF parser (2D drawings: polylines,
          arcs, bulges, ellipses and real B-splines), STEP/IGES via occt worker
  doc/    project schema, document model, undo stack, machines (travel, rapids,
          spindle range and dialect — the thing the program actually runs on)
  geom/   vector math, mesh utilities, slicing, clipper wrapper, silhouette
          (reachability), heightmap, exact drop cutter, coverage raster, crease
          shading (display normals + edges), face grouping — UI-independent
  engine/ five/ (the 5-axis beta: kinematics, the tilted-cutter solve and sweep,
          clamp collisions, setup checks, the assistant), CL data (canonical
          toolpath format), collinear merging, tool geometry
          (one silhouette, drawn in 2D and revolved in 3D), turning inserts
          (ISO shapes, drawn and extruded — a lathe tool is not a solid of
          revolution), lathe profiles inside and out, setup orientation, stock,
          clearance/entry heights, per-strategy operation defaults, fixtures
          (clamp keep-outs), leads/linking + pass ordering, machining regions,
          drawing placement (where an imported DXF sits on the billet), what is
          on the part (features, the room round it in spaces.js, the chamfers
          drawn on it in edge-breaks.js) and what the passes ahead leave of the
          billet (rest.js, standing.js), removal simulation, and strategies/
  workers/ worker pool + job worker, occt import worker
  post/   G-code post engine (Phase 1)
  test/   unit tests (browser + node; ui.test.js runs in the browser only)
```

## Conventions

- **This program writes a file and never touches a machine.** No serial port, no
  network to a controller, no jogging, no cycle start — not as a gap to be
  filled in later, as a rule. It is what makes the safety story hold: every
  mistake in here is one you can find by reading the file, backplotting it and
  dry-running it, because nothing in here can move a spindle. Reading G-code
  *in* is file I/O and stays that way. Anything that would move an axis belongs
  in a sender somebody else wrote.
- Internal units are **millimeters**, coordinates are **Z-up**; conversion only at UI/post boundaries.
- **Mill and lathe are two machines, not two posts.** `doc.machine` scopes what
  the app is looking at and `doc.setups()` is the only way to reach the setups
  of the one in front of you; everything downstream — generate, backplot, post,
  simulate — goes through it, so a lathe program can never end up in a milling
  file.
- A turning CL point is the **centre of the insert's nose radius**, exactly as a
  milling CL point is the centre of the cutter rather than a point on its edge.
  Every turning strategy compensates in Z *and* in X and the simulator rolls a
  circle of that radius along the path. Roughing once compensated the Z and not
  the X while finishing did both: the program read correctly and every diameter
  came out a nose radius oversize.
- The **display** normals of a model are not its mesh normals. `geom/shading.js`
  averages faces together only where the angle between them is gentle enough to
  be one surface, and draws the rest as lines. Averaging unconditionally — which
  is what `computeNormals` does, correctly, for the geometry pipeline — shades a
  machined block and a beach ball identically.
- Resampled paths are for the **computation**, not for the machine.
  `cl.simplify(mergeTolerance(tolerance))` merges collinear runs on the way into
  the CL data; half the tolerance is spent there so the post's arc fitter still
  has budget to put a circle back together.
- The compute core (`geom/`, `engine/`, `io/` parsers) never imports three.js or touches the DOM — it must run headless in workers and Node.
- All document mutations go through undoable commands on `Document`.
- Every strategy emits **CL data** (`src/engine/cl.js`) — position + tool-axis vector; posts and the simulator consume only that.
- New test files: add to `src/test/all.js`.
- A tool has **one** description of its shape. For a milling cutter that is
  `engine/tool-geometry.js`, a silhouette of sections from the tip up: the icons
  mirror it, the viewport revolves it, the reach checks evaluate it. Three
  descriptions is how the viewport ended up drawing a plain cylinder for every
  cutter in the rack.
- **A lathe tool is not a milling cutter and does not go through that path.**
  It does not spin, it has no flutes, and it is not a solid of revolution, so
  revolving a silhouette gives a grey cone for every insert in the drawer.
  `engine/insert.js` describes it the way ISO does — a shape letter, an
  inscribed circle, a nose radius — and the icon, the panel preview and the
  solid in the simulation are all that one polygon at three sizes. Nothing
  fabricates a collet shank or a spindle holder for it either; it has neither.
- On a lathe, X inside CNCAM is a **radius** and X in the G-code is a
  **diameter**. `post/lathe.js` is the only place that converts, and
  `turning.test.js` asserts it — in both directions, because a second doubling
  is as wrong as none.
- **Inside and outside are opposite in every direction.** An external tool
  retreats to a large radius and a boring bar to a small one; roughing works
  inward on the outside and outward on the inside; a chuck blocks the OD and
  leaves the bore alone when it is gripping that bore. Every helper in
  `strategies/turning.js` takes the side as an argument rather than assuming
  external — assuming external is how a boring bar retracts through the wall it
  has just cut.
- Lengths a user can edit are held to a **micron** (`roundMicron`, in
  `app/props/fields.js`). A micron is the resolution of the machines this writes
  for, and anything past it is float noise wearing the clothes of a measurement:
  a diameter derived from a bounding box comes back as `25.400000000000002`,
  which reads as a number somebody chose.
- A strategy that leans the tool also needs its name in `engine/five/ops.js`
  (what the picker hides, `opBlockedReason` refuses and the fingerprint keys a
  pivot edit on), a program that carries `program.fiveAxis`, and no
  `cl.simplify()`.
- A new strategy is not done when it generates. It needs an entry in
  `OP_TYPES`, a label, a catalogue card (`src/app/op-catalog.js`: what it does,
  when to reach for it, the cutter it expects, an icon), defaults in
  `op-defaults.js`, a preferred cutter family in `tool-match.js`, and its
  parameters in `op-params.js`. `workflow.test.js` fails on any of those being
  missing, because a strategy the picker cannot describe is one nobody will
  choose.
- Anything that is only true when a real pointer presses a real element belongs
  in `ui.test.js`, which no-ops under Node. A menu whose handler is correct and
  whose button is removed before the click lands is not a logic error and no
  amount of unit testing finds it — `test.html` loads the app stylesheet for the
  same reason, since an element's geometry is its CSS.
- A strategy is reachability-correct or it is not shippable. When adding one,
  test it against `makeMushroom()` (an overhanging cap) — the fixture exists
  because a bare slice passes every flat-part test and still cuts air under an
  overhang.
- **A panel rebuilt on `change` goes through `app/keep-focus.js`.** A field
  commits as it loses focus, which is in the middle of the click or Tab moving
  to the next one; rebuilding there replaced the control being clicked, the
  caret went to `<body>` and the next keys were read as shortcuts — Delete,
  pressed to clear the next field, deleted the operation. `whenSettled` holds
  the rebuild until the gesture is over and `rebuildKeepingFocus` puts the caret
  back. The props panel, the tree, Machines and Options all use it; a new
  dialog that rebuilds itself on edit should too. And app shortcuts never fire
  while a modal dialog is open.
- **Nothing is approached from below the billet's top.** A hole cycle's R
  plane, a bore's feed plane and a thread mill's rapid stop are an entry gap
  above the hole's top *or the billet's*, whichever is higher
  (`engine/heights.js` holeSurfaceZ) — a job arrives unfaced, and a canned cycle
  rapids down to R. The simulator sweeps a cycle's approach as the rapid it is,
  so an R inside the metal is a `rapidCut`, not a clean hole.
- **Where Top Z only means "start here", the cut starts no higher than the
  billet** (`engine/toolpath.js` clampTopToStock, and the lathe's facing and
  grooving the same way at the end of the bar). There is nothing to cut above
  it, and a Top Z left there fed whole passes through air.
- **A number field that has no meaningful zero says so with `min`** — and
  `integer: true` where a fraction is not a word the control reads (tool
  numbers, flutes). T0 is "no tool" and its length offset is none; S0 is a
  stopped cutter; a cutter of no diameter ran a contour out of memory. What a
  field refuses, `opPreflight` and the strategy's notes still name when it
  arrives from an older file.
- Also run it against `samples/clamp1.stl` via `real-model.test.js`. Synthetic
  fixtures are clean in ways real exports never are: exactly vertical walls,
  exactly meeting vertices, unions that collapse neatly. Anything that unions
  polygons repeatedly needs sliver control (`cleanLoops` + a minimum area), and
  only a real mesh will show you that.
