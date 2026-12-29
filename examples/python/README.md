# Hand files to people from Python

One script with two commands, for a scheduled job or an agent that needs to give someone a file or get one back.

```sh
pip install -r requirements.txt
export GBFILES_API_KEY=gbf_…   # from https://gbfiles.com/dashboard/keys

python handoff.py send report.pdf
python handoff.py ask "Your signed contract"
```

`send` prints a link with a preview and a download button. The file deletes itself after a week. It takes files up to 100 MB.

`ask` prints a link where someone can add files without an account. It waits, then saves what they sent.

Full guide: https://gbfiles.com/docs/python
