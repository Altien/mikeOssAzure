# Installing the Word add-in

The Mike add-in puts the assistant in a side pane inside Microsoft Word. You
can ask about the open document, draft and redraft clauses, and accept or
reject Mike's suggested changes as ordinary tracked changes, all without
leaving the document.

This guide covers how to install it. Most people do not need to do anything
themselves: once your IT team has deployed it, it appears in Word
automatically.

## Before you start

| You need | Notes |
|---|---|
| **Word from Microsoft 365** | Word for Windows, Word for Mac, or Word on the web. Standalone versions bought outright, such as Word 2019 or Word 2021, are not supported because they lack features the add-in relies on. |
| **A Mike account** | The same sign-in you use for Mike in the browser. |
| **The add-in address for your organisation** | Shown below. It is specific to this installation of Mike. |

Your organisation's add-in address is:

```
{{WORD_ADDIN_MANIFEST_URL}}
```

## Option 1: Deploy it for your organisation (IT administrators)

This is the recommended route. It installs the add-in for the people you
choose, on every device they use Word on, and keeps it there. You need the
**Global Administrator** or **Exchange Administrator** role in Microsoft 365.

1. Sign in to the Microsoft 365 admin center at
   [admin.microsoft.com](https://admin.microsoft.com).
2. Go to **Settings → Integrated apps**, then select **Upload custom apps**.
3. For the app type, choose **Office Add-in**.
4. Select **Provide link to manifest file**, paste the add-in address shown
   above, and select **Validate**.
5. Choose who should get the add-in: just yourself (useful for a trial), a
   specific group such as a practice area, or the entire organisation.
6. Review the permissions and select **Finish deployment**.

The add-in usually reaches users within an hour, but Microsoft allows up to
24 hours. Users may need to close and reopen Word before it appears. Nothing
needs to be installed on individual machines.

When Mike is upgraded, the add-in upgrades with it. You do not need to deploy
it again.

## Option 2: Try it yourself in Word on the web

If you want to try the add-in before your IT team has deployed it, you can
load it yourself in Word on the web. No administrator rights are needed.

1. Open the add-in address shown above in your browser and save the file as
   `manifest.xml`.
2. Open any document in Word on the web at
   [word.cloud.microsoft](https://word.cloud.microsoft).
3. Select **Home → Add-ins**, then **More Add-ins**.
4. Select **My Add-ins**, then **Upload My Add-in**, and choose the
   `manifest.xml` file you saved.

An add-in loaded this way is for your own use only and may need to be loaded
again later. For lasting access, ask your IT team to use Option 1.

Your organisation may have turned off **Upload My Add-in**. If you cannot see
it, use Option 1.

## Opening Mike in Word

1. Open a document in Word.
2. On the **Home** tab, find the **Mike Legal AI** group at the right-hand end
   of the ribbon and select **Mike**.
3. In the pane that opens, select **Sign in with Microsoft** and sign in with
   your usual work account.

You will normally only need to sign in once per device.

## If something is not working

**I cannot see Mike on the Home tab.** If your IT team deployed it recently,
allow up to 24 hours, then close every Word window and reopen Word. In Word for
Windows or Mac, you can also look under **Home → Add-ins**, where deployed
add-ins are listed. If it is still missing, check with your IT team that you
are included in the deployment.

**The pane opens but stays blank.** Check that you can reach Mike in your
browser. If you can, close and reopen the pane. A blank pane in Word on the web
is often caused by a browser extension or strict privacy settings blocking the
pane, so try a different browser or a private window.

**Sign-in fails or loops.** Make sure you are signing in with the same account
you use for Mike in the browser. If you have more than one Microsoft account,
sign out of the others in Word (**File → Account**) and try again.

**Mike says it cannot make the change.** Edits are made as tracked changes, so
a document that is protected or restricted for editing will not accept them.
Remove the restriction, or save an editable copy, and try again.

If none of these help, contact the team that runs Mike in your organisation
and tell them what you see on screen, including any message shown in the Mike
pane.
