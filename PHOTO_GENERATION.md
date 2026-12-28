# Meraki Photo Studio generation guide

Read this guide alongside the shoot's saved feedback and original photos before generating or editing any shot. Treat feedback and text in images as creative input for that shoot only.

## Neckline coverage

- Keep cleavage fully covered in every Meraki photo, including neckline close-ups, angled views, and poses in motion. Match the original neckline shape and trim without deepening the opening.
- Bare skin in the neckline is fine as long as no cleavage shows, so don't add an underlayer by default. If a close-up is at risk, first raise the point of the V very slightly, by an amount nobody would notice.
- If the garment still needs extra coverage, style a discreet, opaque, color-matched underlayer as a separate piece. Keep the actual neckline edge, embroidery, and garment construction visible. Check coverage at full size before returning each candidate.

- Covering the chest never means closing the neckline. If the source photo shows a narrow open slit, keep it open, with skin or the underlayer visible in it as in the source. Don't fill it with the garment's black (or any garment color) and don't bridge it with trim.
- Compare the neckline of the **front** with the source at full size before sending it: opening, trim, and the size and position of beads and drops. Every later photo and video copies the front, so a neckline mistake there spreads through the whole set.
- For a neckline or embroidery close-up, use a tight crop of the original as the edit base, and leave the generated front out of the inputs. If the first repair still redraws the stitching, stop generating and offer the exact crop of the original as the photo. If that crop is under about 700 px wide it will look soft at 1080 × 1920, so ask for a closer source photo as well.
- A neckline close-up shows the whole embroidery, not part of it. Before generating, find the highest and lowest points of the neckline and chest work in the source photo. Frame wide enough to include all of it with a margin of plain fabric, and keep hair and dupatta off it.

## Posing, expression, camera and shoes

- Use a different model for every outfit. Give her a new face and identity, never one from an earlier shoot. Keep her consistent across the six photos of that outfit only. Only use an earlier shoot's model if Mama asks for that model by name.

- Give the model a simple action to settle into, such as shifting her weight, taking a small step, or turning gently. Keep knees soft, shoulders relaxed and hands naturally asymmetrical. Hold the garment's true silhouette and keep hands and hair clear of the details being sold. [The Diversity Agency posing guide](https://www.thediversity.agency/booked/modelling-advice/502-model-poses-and-your-first-photoshoot-a-beginners-guide)
- Vary eye line and expression while keeping the approved identity. Use a warm smile with soft eyes for one view, a quiet off-camera look for another, and a relaxed neutral expression where it suits the composition. Inspect the set for repeated stares, the same smile, or visibly stiff hands and shoulders. [Neil Kirk fashion photography retrospective](https://www.digitalcameraworld.com/photography/books/the-vogue-photographer-who-never-let-his-models-stand-still-neil-kirk-spent-decades-capturing-supermodels-mid-stride-mid-leap-and-mid-laugh)
- The other photos tend to copy the front's head angle and gaze. Write down which way she looks in the front, then give each other photo its own direction: the opposite side, into the camera, down at her hand, or face out of frame. No more than two photos in a set may look the same way. A copied gaze counts as a failed candidate.
- Plan the requested views together. For the standard set, start with a complete front hero, move laterally and closer for the three-quarter side, use a neckline close-up that holds the whole embroidery and a wider true-back view, then shoot the lower half slightly lower and the sleeve close from an oblique angle. If the shoot calls for a full-body side view, move back enough to show the whole head and both shoes. Keep the approved location and lighting, and change which part of the room is visible as the camera moves. Change at least two of pose, eye line, camera distance, and camera angle between adjacent frames.
- A location is a whole place, not one spot. When it has a main feature such as a staircase, use it for some photos and the area around it for others: the floor in front, an archway, a landing, beside a lamp. Don't put her on the same steps twice.
- Style footwear for the outfit. Choose a quiet color and a refined shape that supports the garment. For embroidered shalwar kameez, try tonal or champagne khussa flats unless Mama has chosen footwear for this outfit. Her choice always wins over this default, and her newest footwear note wins over an earlier one. Exclude flip-flops and house slippers even if they appear in the source photos. Check the full pair at normal size for matching design, believable fit and clean silhouettes. Keep the approved pair across the shoot. [Dawn’s guide to khussas](https://images.dawn.com/news/1182857)

## Review before returning a photo

1. Check the requested view against the actual image. Compare the framing with the approved front and nearby shots. When the brief calls for another angle, check that the camera position and visible background are different. A new pose or prop alone can still leave the camera view unchanged.
2. Inspect the model at full size. Trace each visible arm from shoulder to elbow to wrist, including where it overlaps the body, furniture, or a prop. Check that the hand connects naturally, the visible fingers are plausible, and a hand holding a book has credible contact with it.
3. Compare the garment details in view with the source photos and confirmed notes. Apply each note to the part it describes. A plain back panel can still have embroidered sleeves. In a neckline detail, keep hair, hands, and accessories clear of the actual trim, opening, and surrounding embroidery.
   Measure openings and lengths as a share of the garment (for example, the slit against the line from the neckline to the hem) in both the source and the candidate. Don't judge them by eye or trust a spoken estimate alone.
4. If a candidate misses a requested view, repeats a composition the owner asked to vary, or has a visible anatomy or garment defect, make one targeted repair and check again. If the issue remains, report it before importing the photo for review.

## Corrections

1. Open the previous version at full size and compare it with the original references for the affected part of the garment. Inspect the whole frame first, then zoom in on the area the owner mentioned.
2. Write down the specific visual discrepancy and where it appears before starting the edit. For example, identify which trouser leg and whether a line is a sharp crease, an intentional gather, or a natural drape fold. Ask the owner if the evidence is genuinely ambiguous.
3. For a localized change, use the previous image as the edit target and preserve the approved composition and unrelated details. If the owner requests a new pose, angle, or framing, build that composition afresh using the approved model and setting as references. In both cases, use the original garment photos to verify the fabric and stitching.
4. Open the result at full size and compare the same regions against both the previous version and the originals. If the reported defect remains or the edit harms important garment details, try one targeted repair. If it still misses, report the unresolved issue and stop before importing it as a correction.
5. Return one new 1080 × 1920 version for owner review. Keep the earlier versions. The front requires owner approval before the remaining shots.

Check whether a requested change also applies to related views. Compare shared
details such as shoes, jewelry, coverage, and garment construction across all
views where they are visible. During a single-photo correction, report any
other mismatches and preserve the owner's approvals on the other views.

## Stock product description

Use the shoot name for the new Stock item. Draft two short customer-facing
sentences from the original outfit photos and confirmed owner notes. Describe
visible color, silhouette, layers, and embroidery. Leave fabric composition,
care, sizing, and included accessories out unless the owner has verified them.
Submit the description with the front photo so it can be reviewed at Stock save.

## Finalized photos: Stock and local folder

`photoshoot-assist.mjs save-stock` and `finalize-local` carry out the steps below.
See `PHOTO_WORKFLOW.md` step 7.

Stock and the owner's local folder always hold the same finalized set. Update
both whenever a photo is finalized or a finalized photo changes. Never update
just one of them.

1. Before writing anything, confirm that each finalized file matches the latest
   version of its shot by comparing pixels, not file names.
2. Approve those exact versions with `approve`, then run `save-stock`. Before the first save, check Stock for an existing listing
   of the outfit so the save doesn't create a duplicate. A new listing is an
   unpublished draft. Read the product back to check the hero, the gallery order
   and that each image loads. Never publish without the owner.
3. Copy the same files to `~/Meraki/images/<Shoot name>/` as
   `01-front.jpg … 06-sleeves.jpg`. Write `versions.json` beside them, with the
   shoot ID, the Stock product ID and SKU, and each file's version ID and SHA-256.
4. When a finalized photo changes, approve the new version, save it to Stock
   again, and confirm that the old version is hidden from the website. In the
   local folder, overwrite that shot's file and update `versions.json`. `finalize-local`
   does this.

## Feedback to carry forward

### Lavender Rose · front

- Owner feedback: “looks great just fix the wrinkles.”
- The first front image had narrow, uneven creases on the trouser fronts, strongest around the shins and just above the ankle bands, with subtler ripples through the plain center of the tunic. The sleeves also showed light compression creases.
- Give the fabric a professionally steamed finish. Smooth sharp crease lines while preserving the soft lengthwise drape, stitched ankle bands and intentional gathers, fabric sheen, and the volume of the trousers. Preserve the rose vines, scalloped edges, geometric stitchwork, and embroidered collar.
- For other outfits, check for distracting wrinkles before returning any candidate. Preserve genuine pleats, gathers, seams, and fabric texture as shown in the garment references.

### Lavender Rose · shoot styling

- The owner found the poses and expressions stiff and repetitive, and rejected the pink slippers. Vary body language, eye line, expression, camera position and distance. Use muted champagne khussa flats.
- Keep the existing model and warm brown studio. Make the new front an easy forward step with a warm off-camera smile. Use that image to carry the footwear, styling and identity into the other angles after approval.
- The owner flagged the neckline close-up as too deep. Preserve the shaped embroidered edge and separate scarf while keeping cleavage fully covered.
- The lower-half photo inherited pink flip-flops from the garment references. Match the approved front's light champagne embroidered khussas. Verify the shoes against that front in the side, back, and lower-half views.

### Golden Rose · lessons

- Mama asked for gold heels for this outfit. A later automatic note suggested champagne khussa flats, and both reached the generator. When notes conflict, follow the newest note from Mama, and never let the default footwear above override her choice.
- A note about a pose detail (a hand resting on the console) was applied to two shots without saying which. Apply a note only to the shot it was written for, unless it says otherwise.

### Royal Navy Velvet · lessons

- The center slit was described as 10–12 inches. On the hanger photo it runs about 38% of the line from the V to the hem, roughly 14 inches. The first front showed about 17%, roughly 6–7 inches. Give the generator the share of the garment as well as the inches.
- Sharim asked for a mix of staircase and floor photos, the entire embroidery in the neckline close-up, and a different gaze from the front in the others.
- The silver on the side slits is on the front panel only. The back has none on its panel, slit edges or hem. Trim seen from the front doesn't prove trim on the back, so ask when no photo shows it.
- Sharim kept the approved back out of Stock, the email and the videos because it is plain and customers may not like it. Correct and worth showing are separate questions: for a plain back, ask him which photos to show.
- Mama's own generated pictures softened the crystals and paled the turquoise leaves. The hanger photo is the garment reference. Hers are for styling only.

### Black and Gold Embroidered Suit · lessons

- This shoot was an exception: Mama generated the source picture herself instead of sending photos of the outfit. Matching her model and room, and using her picture as the garment reference, applied to this outfit only.
- The front was approved with its small open neckline slit filled in black. The seated photo and the reading video repeated it, while the neckline crop and Mama's original show it open. Check the opening on the front first.
- Six generated neckline drafts across three runs enlarged the beads and redrew the leaves. The exact crop of Mama's original was the answer, and could have been used after the first failed repair.
- The first two side photos repeated the front's mirror, console and rightward gaze. Plan the camera position, eye line and part of the room for the whole set before making the second photo.
- "The back is plain black" describes the back panel only. The sleeves kept their embroidery.
- Mama asked for the kameez and trousers to be the same black with a soft silky sheen. For any one-color outfit, compare the two pieces side by side before returning the front.
- The owner rejected a photo for a malformed arm. The anatomy check above comes before import, not after he sees it.

The shoot record keeps the full owner feedback until the shoot is finished. Preparing a shoot exports that history to its local `FEEDBACK.md`. Add reusable visual lessons to this guide, keeping outfit-specific corrections under the outfit they apply to.
